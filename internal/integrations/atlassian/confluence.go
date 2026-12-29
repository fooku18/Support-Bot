package atlassian

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"html"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"lumi/internal/rest"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

const longestExcerpt = 300

var (
	syntax    = regexp.MustCompile(`["\\+\-&|!(){}\[\]^~*?:/\x00-\x1f\x7f]+`)
	highlight = regexp.MustCompile(`@@@(end)?hl@@@`)
	tag       = regexp.MustCompile(`</?[A-Za-z][^>]*>`)
	spacePath = regexp.MustCompile(`^/spaces/([^/?]+)`)
)

func words(query string) (string, error) {
	text := strings.Join(strings.Fields(syntax.ReplaceAllString(query, " ")), " ")
	if text == "" {
		return "", errors.New("the query has no words to search for")
	}
	return text, nil
}

type pageHit struct {
	PageID       string  `json:"pageId"`
	Title        string  `json:"title"`
	SpaceKey     *string `json:"spaceKey"`
	SpaceName    *string `json:"spaceName"`
	Excerpt      string  `json:"excerpt"`
	LastModified string  `json:"lastModified"`
	URL          string  `json:"url"`
}

type result struct {
	Content struct {
		ID, Title string
		Space     struct{ Key, Name string }
	}
	Excerpt               string
	LastModified          string
	ResultGlobalContainer struct{ Title, DisplayURL string }
}

func (w *confluence) address(id string) string {
	return w.site + "/wiki/pages/viewpage.action?pageId=" + url.QueryEscape(id)
}

func (w *confluence) hit(r result) pageHit {
	key := r.Content.Space.Key
	if in := spacePath.FindStringSubmatch(r.ResultGlobalContainer.DisplayURL); key == "" && in != nil {
		key = in[1]
	}
	return pageHit{r.Content.ID, r.Content.Title, optional(key), optional(cmp.Or(r.Content.Space.Name, r.ResultGlobalContainer.Title)),
		excerpt(r.Excerpt), r.LastModified, w.address(r.Content.ID)}
}

func excerpt(marked string) string {
	plain := html.UnescapeString(tag.ReplaceAllString(highlight.ReplaceAllString(marked, ""), " "))
	text := []rune(strings.Join(strings.Fields(plain), " "))
	return string(text[:min(len(text), longestExcerpt)])
}

func (w *confluence) search() tool.Tool {
	type input struct {
		Query, SpaceKey, Cursor string
		MaxResults              int
	}
	return tool.New(tool.Spec{
		Name:        "searchConfluencePages",
		Description: "Full-text search over Confluence pages on the pinned site (same engine as the Confluence search box). Use this when the user gives search terms instead of a page ID; optionally narrow to one spaceKey (personal spaces start with ~)." + howToSearch + " Pass cursor back unchanged for more results." + untrusted,
		Input: schema.Object(searchWords(),
			schema.May("spaceKey", schema.String("Optional space key filter; personal spaces start with ~").Like(`^~?[A-Za-z0-9_-]{1,255}$`)),
			most(hits, mostHits), token("cursor")),
	}, func(ctx context.Context, _ tool.Request, in input) (tool.Result, error) {
		words, err := words(in.Query)
		if err != nil {
			return tool.Result{}, err
		}
		cql := `siteSearch ~ "` + words + `" AND type = page`
		if in.SpaceKey != "" {
			cql += ` AND space = "` + in.SpaceKey + `"`
		}
		query := url.Values{"cql": {cql}, "limit": {strconv.Itoa(cmp.Or(in.MaxResults, hits))}}
		if in.Cursor != "" {
			query.Set("cursor", in.Cursor)
		}
		var answer struct {
			Results []result
			Links   struct{ Next string } `json:"_links"`
		}
		if err := w.Get(ctx, "/wiki/rest/api/search", query, &answer); err != nil {
			return tool.Result{}, err
		}
		if answer.Results == nil {
			return tool.Result{}, w.Lacks("results")
		}
		next, err := url.Parse(answer.Links.Next)
		if err != nil {
			return tool.Result{}, errors.New("the answer of Confluence does not say how to get the next hits; try other words")
		}
		items := make([]pageHit, len(answer.Results))
		for i, one := range answer.Results {
			items[i] = w.hit(one)
		}
		return tool.JSON(struct {
			ReturnedCount int       `json:"returnedCount"`
			Cursor        *string   `json:"cursor"`
			Items         []pageHit `json:"items"`
		}{len(items), optional(next.Query().Get("cursor")), items})
	})
}

func (w *confluence) page() tool.Tool {
	type input struct {
		PageID  string
		StartAt int
	}
	type read struct {
		PageID      string `json:"pageId"`
		Title       string `json:"title"`
		Status      string `json:"status"`
		SpaceID     string `json:"spaceId"`
		URL         string `json:"url"`
		StartAt     int    `json:"startAt,omitempty"`
		NextStartAt *int   `json:"nextStartAt,omitempty"`
		Body        string `json:"body"`
	}
	return tool.New(tool.Spec{
		Name:        "getConfluencePage",
		Description: "Read one Confluence page by its numeric page ID, including its body text. A long page comes in parts: pass nextStartAt back as startAt for the next one. Cite the page link in the answer." + untrusted,
		Input:       schema.Object(schema.Need("pageId", schema.String("Numeric Confluence page ID").Like(`^[1-9][0-9]{0,31}$`)), offset()),
	}, func(ctx context.Context, _ tool.Request, in input) (tool.Result, error) {
		var page struct {
			ID, Title, Status, SpaceID string
			Body                       struct{ Storage *struct{ Value string } }
		}
		if err := w.Get(ctx, rest.Path("/wiki/api/v2/pages/%s", in.PageID), url.Values{"body-format": {"storage"}}, &page); err != nil {
			return tool.Result{}, err
		}
		if page.ID == "" {
			return tool.Result{}, w.Lacks("a page")
		}
		if page.Body.Storage == nil {
			return tool.Result{}, w.Lacks("the text of the page")
		}
		text := []rune(pageText(page.Body.Storage.Value))
		if in.StartAt > len(text) {
			return tool.Result{}, fmt.Errorf("the page has only %d characters", len(text))
		}
		rest := text[in.StartAt:]
		return tool.Fit(1, len(rest), func(n int) any {
			out := read{PageID: page.ID, Title: page.Title, Status: page.Status, SpaceID: page.SpaceID, URL: w.address(page.ID), StartAt: in.StartAt}
			if n < len(rest) {
				n = lineEnd(rest, n)
				next := in.StartAt + n
				out.NextStartAt = &next
			}
			out.Body = string(rest[:n])
			return out
		})
	})
}

func lineEnd(text []rune, n int) int {
	for _, gap := range "\n " {
		for end := n; end > n/2; end-- {
			if text[end-1] == gap {
				return end
			}
		}
	}
	return n
}
