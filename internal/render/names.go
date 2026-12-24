package render

import (
	"fmt"
	"slices"
	"strings"
)

const (
	mostSection  = 3000
	betweenNames = " · "
)

type Names struct {
	Intro string
	Names []string
}

func Lists(head string, lists []Names, end string) Block {
	lists = slices.DeleteFunc(slices.Clone(lists), func(l Names) bool { return len(l.Names) == 0 })
	room := mostSection - size(head) - size("\n"+end)
	for i, l := range lists {
		lists[i].Names = make([]string, len(l.Names))
		for n, name := range l.Names {
			lists[i].Names[n] = Escape(name)
		}
		room -= size("\n" + l.Intro)
	}
	text := head
	for i, l := range lists {
		next := 0
		if i+1 < len(lists) {
			next = size(strings.Join(lists[i+1].Names, betweenNames))
		}
		line := whole(l.Names, max(room-next, room/(len(lists)-i)))
		room -= size(line)
		text += "\n" + l.Intro + line
	}
	return Section(Mrkdwn(text + "\n" + end))
}

func whole(names []string, room int) string {
	if all := strings.Join(names, betweenNames); size(all) <= room {
		return all
	}
	line := fmt.Sprintf("%d more", len(names))
	for shown := 1; shown < len(names); shown++ {
		longer := fmt.Sprintf("%s and %d more", strings.Join(names[:shown], betweenNames), len(names)-shown)
		if size(longer) > room {
			break
		}
		line = longer
	}
	return line
}
