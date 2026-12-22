package render

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	MostCharts     = 2
	MostCategories = 20
	MostSeries     = 12
	MostSegments   = 12
	LongestTitle   = 50
	LongestName    = 20
	LongestAxis    = 50
	chartNotShown  = "_Chart not shown._"
)

var ChartTypes = []string{"line", "bar", "area", "pie"}

type Number float64

func (n *Number) UnmarshalJSON(raw []byte) error {
	if string(raw) == "null" {
		return errors.New("a value is missing")
	}
	return json.Unmarshal(raw, (*float64)(n))
}

type Series struct {
	Name   string   `json:"name"`
	Values []Number `json:"values"`
}

type ChartSpec struct {
	Type       string   `json:"type"`
	Title      string   `json:"title"`
	Categories []string `json:"categories"`
	Series     []Series `json:"series"`
	XLabel     string   `json:"x_label,omitempty"`
	YLabel     string   `json:"y_label,omitempty"`
}

func (c ChartSpec) Fence() string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.Encode(c)
	return "```chart\n" + b.String() + "```"
}

func (c ChartSpec) Block() (Block, error) {
	if err := c.check(); err != nil {
		return nil, err
	}
	points := func(s Series) []any {
		out := make([]any, len(s.Values))
		for i, v := range s.Values {
			out[i] = Block{"label": c.Categories[i], "value": v}
		}
		return out
	}
	chart := Block{"type": c.Type}
	if c.Type == "pie" {
		chart["segments"] = points(c.Series[0])
	} else {
		var series []any
		for _, s := range c.Series {
			series = append(series, Block{"name": s.Name, "data": points(s)})
		}
		axis := Block{"categories": c.Categories}
		for key, label := range map[string]string{"x_label": c.XLabel, "y_label": c.YLabel} {
			if label != "" {
				axis[key] = label
			}
		}
		chart["series"], chart["axis_config"] = series, axis
	}
	return Block{"type": "data_visualization", "title": c.Title, "chart": chart}, nil
}

func (c ChartSpec) check() error {
	names := make([]string, len(c.Series))
	for i, s := range c.Series {
		names[i] = s.Name
		if len(s.Values) != len(c.Categories) {
			return fmt.Errorf("the series %q needs one number per category", s.Name)
		}
	}
	switch {
	case !slices.Contains(ChartTypes, c.Type):
		return fmt.Errorf("the type must be one of: %s", strings.Join(ChartTypes, ", "))
	case !fits(c.Title, LongestTitle):
		return fmt.Errorf("the title needs 1 to %d characters", LongestTitle)
	case (c.XLabel != "" && !fits(c.XLabel, LongestAxis)) || (c.YLabel != "" && !fits(c.YLabel, LongestAxis)):
		return fmt.Errorf("an axis label needs 1 to %d characters", LongestAxis)
	case !distinct(c.Categories, MostCategories):
		return fmt.Errorf("it needs 1 to %d different categories of 1 to %d characters", MostCategories, LongestName)
	case !distinct(names, MostSeries):
		return fmt.Errorf("it needs 1 to %d series with different names of 1 to %d characters", MostSeries, LongestName)
	case c.Type == "pie" && (len(c.Series) != 1 || len(c.Categories) > MostSegments || slices.Min(c.Series[0].Values) <= 0):
		return fmt.Errorf("a pie has one series of positive values and at most %d categories", MostSegments)
	}
	return nil
}

func fits(text string, most int) bool {
	return strings.TrimSpace(text) != "" && utf8.RuneCountInString(text) <= most
}

func distinct(names []string, most int) bool {
	seen := map[string]bool{}
	for _, n := range names {
		if seen[n] || !fits(n, LongestName) {
			return false
		}
		seen[n] = true
	}
	return len(names) >= 1 && len(names) <= most
}
