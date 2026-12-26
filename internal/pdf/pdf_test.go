package pdf_test

import (
	"bytes"
	"compress/zlib"
	"errors"
	"fmt"
	"hash/adler32"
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

func packed(start string, then byte, megabytes int) []byte {
	var out, more bytes.Buffer
	w := zlib.NewWriter(&out)
	w.Write([]byte(start))
	sum, block := adler32.New(), bytes.Repeat([]byte{then}, 1<<20)
	sum.Write([]byte(start))
	if megabytes > 0 {
		w.Write(block)
		w.Flush()
		sum.Write(block)
		begins := out.Len()
		w.Write(block)
		w.Flush()
		more.Write(out.Bytes()[begins:])
		out.Truncate(begins)
	}
	for range megabytes - 1 {
		out.Write(more.Bytes())
		sum.Write(block)
	}
	w.Close()
	return sum.Sum(out.Bytes()[:out.Len()-adler32.Size])
}

func inObjectStream(megabytes int) []byte {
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
	stream := packed(head.String()+body.String(), ' ', megabytes)
	var out bytes.Buffer
	out.WriteString("%PDF-1.5\n%\xe2\xe3\xcf\xd3\n6 0 obj << /Length 40 >> stream\nBT (1 0 obj << /Type /Catalog >> trailer) ET\nendstream endobj\n")
	fmt.Fprintf(&out, "8 0 obj\n<</Type/ObjStm/N 6/First %d/Filter[/FlateDecode]/Length 9 0 R>>stream\r\n", head.Len())
	out.Write(stream)
	fmt.Fprintf(&out, "\r\nendstream\nendobj\n9 0 obj %d endobj\n10 0 obj <</Type/XRef/Root 1 0 R/Length 3>>stream\nabc\nendstream endobj\nstartxref\n0\n%%%%EOF", len(stream))
	return out.Bytes()
}

func TestPagesAreCounted(t *testing.T) {
	t.Parallel()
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
		"in an object stream":  {inObjectStream(0), 3},
		"newest revision wins": {revised, 1},
	} {
		if got, err := pdf.Pages(c.data, 100); err != nil || got != c.want {
			t.Errorf("%s: %d pages, %v; want %d", name, got, err, c.want)
		}
	}
}

func TestUnusablePDFsAreNamed(t *testing.T) {
	t.Parallel()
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

func numbered(from, count int, object string) []byte {
	var head strings.Builder
	for i := range count {
		fmt.Fprintf(&head, "%d 0 ", from+i)
	}
	return objectStream(count, head.Len(), packed(head.String()+object, 0, 0))
}

func timed(data []byte, eachObject time.Duration) (pages int, took time.Duration, err error) {
	began := time.Now()
	pages, err = pdf.PagesBy(data, 100, func() time.Time {
		took += eachObject
		return began.Add(took)
	})
	return pages, took, err
}

func TestSlowPDFsAreGivenUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-20")
	var kids strings.Builder
	for i := range 10_000 {
		fmt.Fprintf(&kids, "%d 0 R ", i+1_000)
	}
	slow := fmt.Appendf(nil, "%%PDF-1.5\n1 0 obj << /Pages 2 0 R >> endobj 2 0 obj << /Kids [%s] >> endobj trailer << /Root 1 0 R >>\n", kids.String())
	slow = append(slow, numbered(1_000, 10_000, "<< /Kids [] /Junk ["+strings.Repeat("1 ", 2_000)+"] >>")...)
	if got, took, err := timed(slow, 10*time.Millisecond); !errors.Is(err, pdf.ErrUnreadable) || took < 5*time.Second || took > 5100*time.Millisecond {
		t.Errorf("a node with 10,000 names, each of which takes 10 ms: %d pages after %s, %v", got, took, err)
	}
	if got, objects, err := timed(slow, 1); !errors.Is(err, pdf.ErrUnreadable) || objects > 2_000 {
		t.Errorf("a node with 10,000 names on a fast machine: %d pages after %d objects, %v", got, objects, err)
	}
	for objects, want := range map[int]error{450_000: nil, 510_000: pdf.ErrUnreadable} {
		many := flat(2)
		for from := 0; from < objects; from += 30_000 {
			many = append(many, numbered(1_000+from, 30_000, "<< >>")...)
		}
		if got, _, err := timed(many, 0); !errors.Is(err, want) {
			t.Errorf("%d objects: %d pages, %v", objects, got, err)
		}
	}
}

func TestHostilePDFsAreBounded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-16")
	bomb := packed("", 0, 100)
	metadata := append(flat(2), fmt.Appendf(nil, "90 0 obj << /Type /Metadata /Filter /FlateDecode /Length %d >> stream\n%s\nendstream endobj", len(bomb), bomb)...)
	damaged := packed("", 0, 30)
	damaged = objectStream(0, 0, damaged[:len(damaged)-20])
	for name, c := range map[string]struct {
		data []byte
		want int
	}{
		"object stream that unpacks to 80 MB": {inObjectStream(80), 0},
		"object stream that unpacks to 20 MB": {inObjectStream(20), 3},
		"metadata that unpacks to 100 MB":     {metadata, 2},
		"a damaged object stream":             {append(flat(2), damaged...), 2},
		"damaged object streams":              {append(flat(2), bytes.Repeat(damaged, 3)...), 0},
		"strings without an end":              {[]byte("%PDF-1.4\n" + strings.Repeat("1 0 obj (", 1<<18)), 0},
		"streams without an end":              {[]byte("%PDF-1.4\n" + strings.Repeat("1 0 obj <<>> stream\n", 1<<17)), 0},
		"arrays in arrays":                    {[]byte("%PDF-1.4\n1 0 obj " + strings.Repeat("[", 2<<20)), 0},
		"one endless array":                   {[]byte("%PDF-1.4\n1 0 obj [" + strings.Repeat("1 ", 1<<20) + "]"), 0},
	} {
		got, took, err := timed(c.data, 50*time.Millisecond)
		if got != c.want || (c.want == 0) != errors.Is(err, pdf.ErrUnreadable) {
			t.Errorf("%s: %d pages, %v", name, got, err)
		}
		if objects := int(took / (50 * time.Millisecond)); objects > 30 {
			t.Errorf("%s: %d objects were read before the end", name, objects)
		}
	}
}
