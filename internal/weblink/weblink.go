package weblink

import (
	"context"
	"crypto/sha256"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode"

	"github.com/jackc/pgx/v5/pgconn"
	"golang.org/x/net/idna"

	"lumi/internal/db"
	"lumi/internal/netguard"
)

const longest = 2048

var (
	marked  = regexp.MustCompile(`(?i)<(https?://[^<>|\s\pZ]+)(?:\|[^<>]*)?>`)
	bare    = regexp.MustCompile("(?i)https?://[^\\s\\pZ\u200b\ufeff<>\"'`|]+")
	nothing = regexp.MustCompile(`(?i)^https?://$`)
	opening = map[byte]string{')': "(", ']': "[", '}': "{"}
	usual   = map[string]string{"http": "80", "https": "443"}
)

func In(text string) []string {
	var out []string
	for _, m := range marked.FindAllStringSubmatch(text, -1) {
		out = append(out, m[1])
	}
	for _, found := range bare.FindAllString(marked.ReplaceAllString(text, " "), -1) {
		if link := ending(found); !nothing.MatchString(link) {
			out = append(out, link)
		}
	}
	return out
}

func ending(link string) string {
	for link != "" {
		last := link[len(link)-1]
		open, closes := opening[last]
		if closes && strings.Count(link, string(last)) <= strings.Count(link, open) || !closes && !strings.ContainsRune(`.,;:!?'"*_~`, rune(last)) {
			break
		}
		link = link[:len(link)-1]
	}
	return link
}

func Public(link string) (string, bool) {
	u, err := url.Parse(link)
	if err != nil || len(link) > longest || usual[u.Scheme] == "" || u.User != nil {
		return "", false
	}
	given := u.Hostname()
	if strings.ContainsFunc(given, func(r rune) bool { return r > unicode.MaxASCII }) {
		given, err = idna.Lookup.ToASCII(given)
	}
	host, named := netguard.Name(given)
	port := u.Port()
	if err != nil || !named || netguard.Local(host) || port != "" && port != "80" && port != "443" {
		return "", false
	}
	u.Host = host
	if port != "" && port != usual[u.Scheme] {
		u.Host += ":" + port
	}
	u.Fragment, u.RawFragment = "", ""
	if u.Path == "" {
		u.Path = "/"
	}
	u.RawQuery = escaped(u.RawQuery)
	return u.String(), true
}

func escaped(query string) string {
	const digits = "0123456789ABCDEF"
	var out strings.Builder
	for i := range len(query) {
		if c := query[i]; c > ' ' && c < 0x7f {
			out.WriteByte(c)
		} else {
			out.Write([]byte{'%', digits[c>>4], digits[c&15]})
		}
	}
	return out.String()
}

func hash(address string) []byte {
	sum := sha256.Sum256([]byte(address))
	return sum[:]
}

type Writer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

func Keep(ctx context.Context, w Writer, conversation string, texts ...string) error {
	var hashes [][]byte
	for _, text := range texts {
		for _, link := range In(text) {
			if address, ok := Public(link); ok {
				hashes = append(hashes, hash(address))
			}
		}
	}
	if len(hashes) == 0 {
		return nil
	}
	_, err := w.Exec(ctx, "insert into conversation_links (conversation_id, link) select $1, unnest($2::bytea[]) on conflict do nothing", conversation, hashes)
	return err
}

func Known(ctx context.Context, q db.Querier, conversation, run, address string) (bool, error) {
	var sent bool
	if err := q.QueryRow(ctx, "select exists (select 1 from conversation_links where conversation_id = $1 and link = $2)", conversation, hash(address)).Scan(&sent); err != nil || sent {
		return sent, err
	}
	found, err := db.Strings(ctx, q, `select s->>'url' from conversations c join messages m on m.conversation_id = c.id and m.epoch = c.epoch,
		json_array_elements(m.blocks) b, json_array_elements(b->'sources') s
		where c.id = $1 and not c.private and m.run_id = $2 and b->>'kind' = 'search'`, conversation, run)
	return slices.ContainsFunc(found, func(link string) bool {
		one, ok := Public(link)
		return ok && one == address
	}), err
}
