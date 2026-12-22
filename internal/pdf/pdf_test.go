package pdf_test

import (
	"bytes"
	"compress/zlib"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"lumi/internal/pdf"
	"lumi/internal/spec"
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func flat(pages int) []byte {
	var kids, objects strings.Builder
	for i := range pages {
		fmt.Fprintf(&kids, "%d 0 R ", i+3)
		fmt.Fprintf(&objects, "%d 0 obj << /Type /Page /Parent 2 0 R >> endobj\n", i+3)
	}
	return fmt.Appendf(nil, "%%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [%s] /Count 1 >> endobj\n%strailer << /Root 1 0 R >>\n%%%%EOF\n", kids.String(), objects.String())
}

func packed(t *testing.T, plain []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zlib.NewWriter(&b)
	w.Write(plain)
	w.Close()
	return b.Bytes()
}

func inObjectStream(t *testing.T, padding int) []byte {
	t.Helper()
	objects := []string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids 7 0 R >>",
		"<< /Type /Pages /Kids [4 0 R 5 0 R] >>",
		"<< /Type /Page /Contents 6 0 R >>",
		"<< /Type /Page /Title (a \\) 9 0 obj ( nested )) >>",
	}
	var head, body strings.Builder
	for i, o := range objects {
		fmt.Fprintf(&head, "%d %d ", i+1, body.Len())
		body.WriteString(o + " ")
	}
	fmt.Fprintf(&head, "7 %d ", body.Len())
	body.WriteString("[ 3 0 R 5 0 R ]")
	stream := packed(t, []byte(head.String()+body.String()+strings.Repeat(" ", padding)))
	var out bytes.Buffer
	out.WriteString("%PDF-1.5\n%\xe2\xe3\xcf\xd3\n6 0 obj << /Length 40 >> stream\nBT (1 0 obj << /Type /Catalog >> trailer) ET\nendstream endobj\n")
	fmt.Fprintf(&out, "8 0 obj\n<</Type/ObjStm/N 6/First %d/Filter[/FlateDecode]/Length 9 0 R>>stream\r\n", head.Len())
	out.Write(stream)
	fmt.Fprintf(&out, "\r\nendstream\nendobj\n9 0 obj %d endobj\n10 0 obj <</Type/XRef/Root 1 0 R/Length 3>>stream\nabc\nendstream endobj\nstartxref\n0\n%%%%EOF", len(stream))
	return out.Bytes()
}

func TestPagesAreCounted(t *testing.T) {
	spec.Covers(t, "FIL-10")
	revised := append(flat(3), "2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj trailer << /Root 1 0 R >>"...)
	for name, c := range map[string]struct {
		data []byte
		want int
	}{
		"text":                 {fixture(t, "dispatch.pdf"), 1},
		"scan":                 {fixture(t, "scanned.pdf"), 1},
		"many":                 {flat(100), 100},
		"more than asked for":  {flat(150), 101},
		"in an object stream":  {inObjectStream(t, 0), 3},
		"newest revision wins": {revised, 1},
	} {
		if got, err := pdf.Pages(c.data, 100); err != nil || got != c.want {
			t.Errorf("%s: %d pages, %v; want %d", name, got, err, c.want)
		}
	}
}

func TestUnusablePDFsAreNamed(t *testing.T) {
	spec.Covers(t, "FIL-10")
	scanned := fixture(t, "scanned.pdf")
	for name, c := range map[string]struct {
		data []byte
		want error
	}{
		"encrypted":        {fixture(t, "encrypted.pdf"), pdf.ErrEncrypted},
		"cut off":          {scanned[:200], pdf.ErrUnreadable},
		"garbage":          {[]byte("%PDF-1.4\nnot a document"), pdf.ErrUnreadable},
		"another type":     {[]byte("\x89PNG\r\n\x1a\n"), pdf.ErrUnreadable},
		"no pages":         {flat(0), pdf.ErrUnreadable},
		"a page is absent": {bytes.Replace(flat(3), []byte("4 0 obj"), []byte("9 0 obj"), 1), pdf.ErrUnreadable},
		"no such offset":   {append(flat(0), "\n2 0 obj << /Kids [7 0 R] >> endobj 3 0 obj << /Type /ObjStm /N 1 /First 9223372036854775807 /Length 9 >> stream\n7 1 << >>\nendstream endobj"...), pdf.ErrUnreadable},
		"pages in a loop":  {bytes.Replace(flat(3), []byte("/Kids ["), []byte("/Kids [2 0 R "), 1), pdf.ErrUnreadable},
	} {
		if got, err := pdf.Pages(c.data, 100); !errors.Is(err, c.want) {
			t.Errorf("%s: %d pages, %v; want %v", name, got, err, c.want)
		}
	}
}

func objectStream(count, first int, stream []byte) []byte {
	return fmt.Appendf(nil, "9 0 obj << /Type /ObjStm /N %d /First %d /Filter /FlateDecode /Length %d >> stream\n%s\nendstream endobj\n", count, first, len(stream), stream)
}

func numbered(t *testing.T, from, count int, object string) []byte {
	t.Helper()
	var head strings.Builder
	for i := range count {
		fmt.Fprintf(&head, "%d 0 ", from+i)
	}
	return objectStream(count, head.Len(), packed(t, []byte(head.String()+object)))
}

func within(t *testing.T, limit time.Duration, name string, data []byte) (pages int, err error) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		pages, err = pdf.Pages(data, 100)
	}()
	select {
	case <-done:
		return pages, err
	case <-time.After(limit):
		t.Fatalf("%s: no end after %s", name, limit)
		return 0, nil
	}
}

func TestSlowPDFsAreGivenUp(t *testing.T) {
	spec.Covers(t, "FIL-20")
	var kids strings.Builder
	for i := range 60_000 {
		fmt.Fprintf(&kids, "%d 0 R ", i+1_000)
	}
	slow := fmt.Appendf(nil, "%%PDF-1.5\n1 0 obj << /Pages 2 0 R >> endobj 2 0 obj << /Kids [%s] >> endobj trailer << /Root 1 0 R >>\n", kids.String())
	slow = append(slow, numbered(t, 1_000, 190_000, "<< /Kids [] /Junk ["+strings.Repeat("1 ", 190_000)+"] >>")...)
	slow = append(slow, objectStream(0, 0, packed(t, make([]byte, 60<<20)))...)
	if got, err := within(t, 12*time.Second, "a node with 60,000 names", slow); !errors.Is(err, pdf.ErrUnreadable) {
		t.Errorf("a node with 60,000 names: %d pages, %v", got, err)
	}
	for objects, want := range map[int]error{450_000: nil, 510_000: pdf.ErrUnreadable} {
		many := flat(2)
		for from := 0; from < objects; from += 30_000 {
			many = append(many, numbered(t, 1_000+from, 30_000, "<< >>")...)
		}
		if got, err := pdf.Pages(many, 100); !errors.Is(err, want) {
			t.Errorf("%d objects: %d pages, %v", objects, got, err)
		}
	}
}

func TestHostilePDFsAreBounded(t *testing.T) {
	spec.Covers(t, "FIL-16")
	bomb := packed(t, make([]byte, 300<<20))
	metadata := append(flat(2), fmt.Appendf(nil, "90 0 obj << /Type /Metadata /Filter /FlateDecode /Length %d >> stream\n%s\nendstream endobj", len(bomb), bomb)...)
	damaged := packed(t, make([]byte, 30<<20))
	damaged = objectStream(0, 0, damaged[:len(damaged)-20])
	for name, c := range map[string]struct {
		data []byte
		want int
	}{
		"object stream that unpacks to 80 MB": {inObjectStream(t, 80<<20), 0},
		"object stream that unpacks to 20 MB": {inObjectStream(t, 20<<20), 3},
		"metadata that unpacks to 300 MB":     {metadata, 2},
		"a damaged object stream":             {append(flat(2), damaged...), 2},
		"damaged object streams":              {append(flat(2), bytes.Repeat(damaged, 3)...), 0},
		"strings without an end":              {[]byte("%PDF-1.4\n" + strings.Repeat("1 0 obj (", 2<<20)), 0},
		"streams without an end":              {[]byte("%PDF-1.4\n" + strings.Repeat("1 0 obj <<>> stream\n", 1<<20)), 0},
		"arrays in arrays":                    {[]byte("%PDF-1.4\n1 0 obj " + strings.Repeat("[", 18<<20)), 0},
		"one endless array":                   {[]byte("%PDF-1.4\n1 0 obj [" + strings.Repeat("1 ", 9<<20) + "]"), 0},
	} {
		start := time.Now()
		got, err := pdf.Pages(c.data, 100)
		if got != c.want || (c.want == 0) != errors.Is(err, pdf.ErrUnreadable) {
			t.Errorf("%s: %d pages, %v", name, got, err)
		}
		if took := time.Since(start); took > 10*time.Second {
			t.Errorf("%s took %s", name, took)
		}
	}
}
