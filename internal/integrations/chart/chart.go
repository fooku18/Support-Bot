package chart

import (
	"context"
	"fmt"
	"strings"

	"lumi/internal/render"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

func Tool() tool.Tool {
	name := schema.String("").Between(1, render.LongestName)
	axis := schema.String("").Between(1, render.LongestAxis)
	return tool.New(tool.Spec{
		Name:        "chart",
		Description: fmt.Sprintf("Draw a chart in the reply when it makes numbers clearer or the asker wants one. Returns a fenced chart block: paste it into the reply where the chart belongs, and Slack shows the chart in its place. Up to %d charts per reply. Aggregate or pick a window to stay within the limits, and keep the key numbers in the text too.", render.MostCharts),
		Input: schema.Object(
			schema.Need("type", schema.String("").OneOf(render.ChartTypes...)),
			schema.Need("title", schema.String("").Between(1, render.LongestTitle)),
			schema.Need("categories", schema.List("", name).Between(1, render.MostCategories)),
			schema.Need("series", schema.List(fmt.Sprintf("One number per category, in order. A pie has one series of positive values and at most %d categories.", render.MostSegments), schema.Object(
				schema.Need("name", name),
				schema.Need("values", schema.List("", schema.Number(""))),
			)).Between(1, render.MostSeries)),
			schema.May("x_label", axis),
			schema.May("y_label", axis),
		),
		Public: true,
	}, func(_ context.Context, _ tool.Request, in render.ChartSpec) (tool.Result, error) {
		for _, text := range texts(&in) {
			*text = strings.TrimSpace(*text)
		}
		if _, err := in.Block(); err != nil {
			return tool.Result{Text: fmt.Sprintf("Not a valid chart: %v.", err), Error: true}, nil
		}
		return tool.Result{Text: in.Fence()}, nil
	})
}

func texts(c *render.ChartSpec) []*string {
	out := []*string{&c.Title, &c.XLabel, &c.YLabel}
	for i := range c.Categories {
		out = append(out, &c.Categories[i])
	}
	for i := range c.Series {
		out = append(out, &c.Series[i].Name)
	}
	return out
}
