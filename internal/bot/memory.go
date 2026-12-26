package bot

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/jackc/pgx/v5"

	"lumi/internal/render"
	"lumi/internal/settings"
)

const (
	notesOnPage      = 10
	charactersOnPage = 8_500
)

var (
	listing  = regexp.MustCompile(`(?i)^\s*(?:list(?:\s+([1-9][0-9]{0,5}))?)?\s*$`)
	numbered = regexp.MustCompile(`(?s)^\s*#?([1-9][0-9]{0,8})(?:(?:\r\n|[ \t\n])(.*))?$`)
)

func (b *Bot) addMemory() {
	b.OnCommand(Command{Name: "memory", Args: "[list [page]]", Short: "channel notes, `!memory remember &lt;text&gt;` adds one", Do: b.listNotes})
	b.OnCommand(Command{Name: "memory remember", Args: "<text>", Members: true, Do: remember})
	b.OnCommand(Command{Name: "memory replace", Args: "#<id> <text>", Members: true, Do: replaceNote})
	b.OnCommand(Command{Name: "memory delete", Args: "#<id>", Members: true, Do: deleteNote})
}

func (c Call) note(text string) settings.NoteChange {
	return settings.NoteChange{Team: c.Team, Channel: c.Channel, User: c.User, Thread: c.Thread, Source: c.Source, Text: text}
}

func remember(_ context.Context, c Call) (Work, error) {
	if c.Text == "" {
		return nil, errUsage
	}
	return func(ctx context.Context, tx pgx.Tx) (Then, error) {
		id, err := settings.Remember(ctx, tx, c.note(c.Text))
		return Then{Say: []Reply{confirmation(c.Subject, c.Source, fmt.Sprintf("saved note #%d.\n%s", id, c.Text))}}, err
	}, nil
}

func replaceNote(_ context.Context, c Call) (Work, error) {
	m := numbered.FindStringSubmatch(c.Text)
	if m == nil || m[2] == "" {
		return nil, errUsage
	}
	id, _ := strconv.Atoi(m[1])
	return func(ctx context.Context, tx pgx.Tx) (Then, error) {
		err := settings.ReplaceNote(ctx, tx, id, c.note(m[2]))
		return Then{Say: []Reply{confirmation(c.Subject, c.Source, fmt.Sprintf("replaced note #%d.\n%s", id, m[2]))}}, err
	}, nil
}

func deleteNote(_ context.Context, c Call) (Work, error) {
	m := numbered.FindStringSubmatch(c.Text)
	if m == nil || strings.TrimSpace(m[2]) != "" {
		return nil, errUsage
	}
	id, _ := strconv.Atoi(m[1])
	return func(ctx context.Context, tx pgx.Tx) (Then, error) {
		err := settings.DeleteNote(ctx, tx, id, c.note(""))
		return Then{Say: []Reply{confirmation(c.Subject, c.Source, fmt.Sprintf("deleted note #%d. Deletion does not remove Slack history, earlier requests or backups.", id))}}, err
	}, nil
}

func (b *Bot) listNotes(ctx context.Context, c Call) (Work, error) {
	m := listing.FindStringSubmatch(c.Text)
	if m == nil {
		return nil, errUsage
	}
	notes, err := settings.Notes(ctx, b.DB, c.Team, c.Channel)
	if err != nil {
		return nil, err
	}
	pages, page := onPages(notes), 1
	if m[1] != "" {
		page, _ = strconv.Atoi(m[1])
	}
	if page > len(pages) {
		return tells(fmt.Sprintf("The memory has %d page(s).", len(pages))), nil
	}
	heading := fmt.Sprintf("Channel memory · page %d/%d\nListed %s", page, len(pages), minute(b.Now()))
	if len(notes) == 0 {
		heading += "\nNo saved notes."
	}
	blocks := []any{render.Section(render.Plain(heading))}
	if len(notes) > 0 {
		blocks = append(blocks, table(pages[page-1]))
	}
	return answers(Reply{Subject: c.Subject, Text: render.Escape(heading), Blocks: blocks}), nil
}

func onPages(notes []settings.Note) [][]settings.Note {
	pages := [][]settings.Note{nil}
	characters := 0
	for _, n := range notes {
		last := len(pages) - 1
		size := len(utf16.Encode([]rune(n.Text))) + 50
		if len(pages[last]) == notesOnPage || (len(pages[last]) > 0 && characters+size > charactersOnPage) {
			pages, characters = append(pages, nil), 0
			last++
		}
		pages[last] = append(pages[last], n)
		characters += size
	}
	return pages
}

func table(notes []settings.Note) render.Block {
	raw := func(text string) any { return render.Block{"type": "raw_text", "text": text} }
	rows := []any{[]any{raw("ID"), raw("Note"), raw("Last confirmed")}}
	for _, n := range notes {
		rows = append(rows, []any{raw(fmt.Sprintf("#%d", n.ID)), raw(n.Text), richText(literal(minute(n.ConfirmedAt)+"\n"), person(n.ConfirmedBy))})
	}
	wrapped := func(on bool) any { return render.Block{"is_wrapped": on} }
	return render.Block{"type": "table", "column_settings": []any{wrapped(false), wrapped(true), wrapped(true)}, "rows": rows}
}

func minute(t time.Time) string { return t.UTC().Format("2006-01-02 15:04") + " UTC" }
