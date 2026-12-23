package ui

import (
	"cmp"
	"fmt"
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"lumi/internal/usage"
)

func grouped(n any) string {
	digits, sign := fmt.Sprint(n), ""
	if digits[0] == '-' {
		sign, digits = "-", digits[1:]
	}
	whole, rest, _ := strings.Cut(digits, ".")
	for i := len(whole) - 3; i > 0; i -= 3 {
		whole = whole[:i] + "," + whole[i:]
	}
	if rest != "" {
		rest = "." + rest
	}
	return sign + whole + rest
}

func usd(amount float64) string {
	decimals := 2
	if amount > 0 && amount < 1 {
		decimals = 2 - int(math.Floor(math.Log10(amount)))
	}
	text := strconv.FormatFloat(amount, 'f', decimals, 64)
	for ; decimals > 2 && strings.HasSuffix(text, "0"); decimals-- {
		text = text[:len(text)-1]
	}
	return "$" + grouped(text)
}

func short(n int64) string {
	for _, unit := range []struct {
		size float64
		sign string
	}{{1e9, "B"}, {1e6, "M"}, {1e3, "K"}} {
		if size := float64(n) / unit.size; n >= 10_000 && size >= 0.99995 {
			return strings.TrimSuffix(strconv.FormatFloat(size, 'f', 1, 64), ".0") + unit.sign
		}
	}
	return grouped(n)
}

func share(part, whole int) string {
	if whole == 0 {
		return "—"
	}
	return fmt.Sprintf("%.1f%%", float64(part)*100/float64(whole))
}

func duration(ms float64) string {
	switch {
	case ms < 999.5:
		return fmt.Sprintf("%.0f ms", ms)
	case ms < 59_950:
		return fmt.Sprintf("%.1f s", ms/1000)
	}
	seconds := int(math.Round(ms / 1000))
	return fmt.Sprintf("%d min %d s", seconds/60, seconds%60)
}

func ofPriced(priced, measured int) string {
	return fmt.Sprintf("%s of %s priced", grouped(priced), count(measured, "request"))
}

func day(t time.Time) string { return t.UTC().Format(time.DateOnly) }

const (
	longestChart = 92
	plotHeight   = 160
	gap          = 2 * 100.0 / plotHeight
	thinnest     = 1 * 100.0 / plotHeight
	dayLabels    = 8
)

type series struct {
	Name, Class string
	values      map[string]float64
}

type chart struct {
	Title     string
	Range     usage.Range
	Series    []series
	Top, Half string
	Days      []column
}

type column struct {
	Day, Label, Says string
	Values           []string
	Blocks           []block
}

type block struct{ Class, Y, Height string }

type measure struct {
	least      float64
	show, axis func(float64) string
	nothing    string
}

func draw(title string, r usage.Range, all []series, m measure) *chart {
	days := int(r.To.Sub(r.From).Hours()/24) + 1
	if days > longestChart {
		return nil
	}
	c := &chart{Title: title, Range: r, Series: all}
	highest := 0.0
	for i := range days {
		at, sum := day(r.From.AddDate(0, 0, i)), 0.0
		for _, s := range all {
			sum += s.values[at]
		}
		highest = max(highest, sum)
	}
	top := niceTop(highest, m.least)
	c.Top, c.Half = m.axis(top), m.axis(top/2)
	every := (days + dayLabels - 1) / dayLabels
	for i := range days {
		one := column{Day: day(r.From.AddDate(0, 0, i))}
		if i%every == 0 {
			one.Label = one.Day[5:]
		}
		var says []string
		y := 100.0
		for _, s := range all {
			value := s.values[one.Day]
			one.Values = append(one.Values, m.show(value))
			if value <= 0 {
				continue
			}
			says = append(says, strings.TrimSpace(s.Name+" "+m.show(value)))
			full, above := value*100/top, 0.0
			if len(one.Blocks) > 0 {
				above = gap
			}
			y -= full
			one.Blocks = append(one.Blocks, block{s.Class, percent(y), percent(max(full-above, thinnest))})
		}
		one.Says = one.Day + ": " + cmp.Or(strings.Join(says, ", "), m.nothing)
		c.Days = append(c.Days, one)
	}
	return c
}

func percent(value float64) string { return strconv.FormatFloat(value, 'f', 2, 64) + "%" }

func niceTop(value, least float64) float64 {
	if value <= least {
		return least
	}
	power := math.Pow(10, math.Floor(math.Log10(value)))
	for _, factor := range []float64{1, 2, 4, 6, 8} {
		if factor*power >= value {
			return factor * power
		}
	}
	return 10 * power
}

func axis(value float64) string {
	rounded, _ := strconv.ParseFloat(strconv.FormatFloat(value, 'g', 2, 64), 64)
	return grouped(strconv.FormatFloat(rounded, 'f', -1, 64))
}

func runsChart(r usage.Range, runs []usage.RunsOfDay) *chart {
	values := map[string]float64{}
	for _, d := range runs {
		values[day(d.Day)] = float64(d.Runs)
	}
	return draw("Runs per day", r, []series{{"Runs", "s1", values}}, measure{2, func(n float64) string { return grouped(int(n)) }, axis, "no run"})
}

func costChart(r usage.Range, costs []usage.CostOfDay) *chart {
	sums := map[string]float64{}
	for _, c := range costs {
		sums[c.Model] += c.USD
	}
	models := slices.SortedFunc(maps.Keys(sums), func(a, b string) int { return cmp.Or(cmp.Compare(sums[b], sums[a]), cmp.Compare(a, b)) })
	own := min(3, len(models))
	var all []series
	for i, name := range models[:own] {
		all = append(all, series{name, fmt.Sprintf("s%d", i+1), map[string]float64{}})
	}
	if len(models) > own {
		all = append(all, series{"Other models", "other", map[string]float64{}})
	}
	for _, c := range costs {
		i := slices.Index(models[:own], c.Model)
		if i < 0 {
			i = own
		}
		all[i].values[day(c.Day)] += c.USD
	}
	show := func(amount float64) string {
		if amount == 0 {
			return "—"
		}
		return usd(amount)
	}
	return draw("Estimated cost per day by model", r, all, measure{0.01, show, func(n float64) string { return "$" + axis(n) }, "no request with a price"})
}
