package fakeslack

import (
	"cmp"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

const scopes = "app_mentions:read,channels:history,channels:read,chat:write,chat:write.public,files:read,files:write,groups:history,groups:read,im:history,im:read,reactions:write,search:read.public,users:read,users:read.email"

type reply map[string]any

func failure(code string) reply { return reply{"ok": false, "error": code} }

func params(r *http.Request) (url.Values, error) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
	if err != nil {
		return nil, err
	}
	values := r.URL.Query()
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(body, &fields); err != nil {
			return nil, err
		}
		for k, v := range fields {
			var text string
			if json.Unmarshal(v, &text) == nil {
				values.Set(k, text)
			} else if string(v) != "null" {
				values.Set(k, string(v))
			}
		}
		return values, nil
	}
	form, err := url.ParseQuery(string(body))
	if err != nil {
		return nil, err
	}
	maps.Copy(values, form)
	return values, nil
}

func (s *Slack) api(w http.ResponseWriter, r *http.Request) {
	method := strings.TrimPrefix(r.URL.Path, "/api/")
	p, err := params(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, Call{Method: method, Params: p, At: time.Now()})
	if wait := s.tooOften(method); wait > 0 {
		writeFault(w, &Fault{RetryAfter: int(math.Ceil(wait.Seconds()))})
		return
	}
	var fault *Fault
	if s.fault != nil {
		fault = s.fault(method, p)
	}
	if fault != nil && fault.Hold != nil {
		s.mu.Unlock()
		hungUp := r.Context().Done()
		if fault.Deaf {
			hungUp = nil
		}
		select {
		case <-fault.Hold:
		case <-hungUp:
		}
		s.mu.Lock()
		if *fault == (Fault{Hold: fault.Hold, Deaf: fault.Deaf}) {
			fault = nil
		}
	}
	if fault != nil && !fault.AfterEffect {
		writeFault(w, fault)
		return
	}
	out := s.dispatch(method, p, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), r)
	s.record(method, p, out)
	switch code := out["error"]; code {
	case "no_text", "invalid_blocks", "invalid_blocks_format", "invalid_attachments", "msg_blocks_too_long", "invalid_arguments":
		s.refused = append(s.refused, fmt.Sprintf("%s: %s: %s%s", method, code, p.Get("blocks"), p.Get("view")))
	}
	if fault != nil {
		writeFault(w, fault)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Oauth-Scopes", strings.Join(slices.DeleteFunc(strings.Split(scopes, ","), func(one string) bool { return slices.Contains(s.lacking, one) }), ","))
	json.NewEncoder(w).Encode(out)
}

func writeFault(w http.ResponseWriter, f *Fault) {
	if f.Location != "" {
		w.Header().Set("Location", f.Location)
		w.WriteHeader(http.StatusFound)
		return
	}
	if f.RetryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(f.RetryAfter))
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	if f.Status > 0 {
		w.WriteHeader(f.Status)
		return
	}
	if f.Error != "" {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(failure(f.Error))
		return
	}
	panic(http.ErrAbortHandler)
}

func (s *Slack) dispatch(method string, p url.Values, token string, r *http.Request) reply {
	if token == "" || !strings.HasPrefix(token, "x") {
		if t := p.Get("token"); t != "" {
			token = t
		}
	}
	switch method {
	case "oauth.v2.access":
		return s.oauth(p, r)
	case "apps.connections.open":
		if token != AppToken {
			return failure("invalid_auth")
		}
		return reply{"ok": true, "url": "wss://wss-primary.slack.com/link/?ticket=" + s.sockets.ticket()}
	}
	if token != BotToken {
		return failure("invalid_auth")
	}
	switch method {
	case "auth.test":
		return reply{"ok": true, "url": "https://e2e.slack.com/", "team": "E2E", "team_id": TeamID, "user": "lumi", "user_id": BotUser, "bot_id": BotID, "is_enterprise_install": false}
	case "bots.info":
		return reply{"ok": true, "bot": reply{"id": p.Get("bot"), "name": "bot " + p.Get("bot"), "app_id": AppID}}
	case "users.info":
		u := s.users[p.Get("user")]
		if u == nil {
			return failure("user_not_found")
		}
		return reply{"ok": true, "user": userView(u)}
	case "users.lookupByEmail":
		for _, u := range s.users {
			if u.Email != "" && u.Email == p.Get("email") {
				return reply{"ok": true, "user": userView(u)}
			}
		}
		return failure("users_not_found")
	case "users.conversations":
		return s.ownChannels(p)
	case "views.open":
		return s.open(p.Get("trigger_id"), json.RawMessage(p.Get("view")))
	case "files.info":
		f := s.files[p.Get("file")]
		if f == nil || f.Deleted {
			return failure("file_not_found")
		}
		return reply{"ok": true, "file": s.fileView(f)}
	case "files.getUploadURLExternal":
		id := s.nextID("F")
		s.uploads[id] = &File{ID: id, Name: p.Get("filename"), User: BotUser, MIME: "text/markdown"}
		return reply{"ok": true, "upload_url": "https://files.slack.com/upload/v1/" + id, "file_id": id}
	case "files.completeUploadExternal":
		return s.completeUpload(p)
	case "assistant.search.context":
		return s.search(p)
	}
	c := s.channels[p.Get("channel")]
	if c == nil || (c.Private && !slices.Contains(c.Members, BotUser)) {
		return failure("channel_not_found")
	}
	switch method {
	case "conversations.info":
		return reply{"ok": true, "channel": channelView(c)}
	case "conversations.members":
		members, next := onPage(slices.Clone(c.Members), p)
		return reply{"ok": true, "members": members, "response_metadata": reply{"next_cursor": next}}
	case "conversations.history":
		return s.history(c, p)
	case "conversations.replies":
		return s.replies(c, p)
	case "chat.getPermalink":
		m := s.find(c.ID, p.Get("message_ts"))
		if m == nil || m.Deleted {
			return failure("message_not_found")
		}
		return reply{"ok": true, "channel": c.ID, "permalink": Permalink(c.ID, m.TS, m.ThreadTS)}
	}
	member := slices.Contains(c.Members, BotUser)
	if c.Archived {
		return failure("is_archived")
	}
	switch method {
	case "chat.postMessage":
		if !member && (c.Private || slices.Contains(s.lacking, "chat:write.public")) {
			return failure("not_in_channel")
		}
		return s.post(c, p)
	case "chat.postEphemeral":
		if !slices.Contains(c.Members, p.Get("user")) {
			return failure("user_not_in_channel")
		}
		if code := validBlocks(p); code != "" {
			return failure(code)
		}
		ts := s.nextTS()
		s.ephemerals = append(s.ephemerals, Ephemeral{Channel: c.ID, TS: ts, User: p.Get("user"), ThreadTS: p.Get("thread_ts"), Text: p.Get("text"), Blocks: raw(p, "blocks"), At: time.Now()})
		s.touched()
		return reply{"ok": true, "message_ts": ts}
	case "chat.update":
		m := s.find(c.ID, p.Get("ts"))
		if m == nil || m.Deleted {
			return failure("message_not_found")
		}
		if m.BotID != BotID {
			return failure("cant_update_message")
		}
		if code := validBlocks(p); code != "" {
			return failure(code)
		}
		m.Text = p.Get("text")
		if p.Has("blocks") || p.Has("text") {
			m.Blocks = raw(p, "blocks")
		}
		if p.Has("metadata") {
			m.Metadata = raw(p, "metadata")
		}
		m.Edited = true
		m.Versions = append(m.Versions, string(m.Blocks))
		s.touched()
		return reply{"ok": true, "channel": c.ID, "ts": m.TS, "text": m.Text}
	case "chat.delete":
		m := s.find(c.ID, p.Get("ts"))
		if m == nil || m.Deleted {
			return failure("message_not_found")
		}
		if m.BotID != BotID {
			return failure("cant_delete_message")
		}
		m.Deleted, m.DeletedAt = true, time.Now()
		s.touched()
		return reply{"ok": true, "channel": c.ID, "ts": m.TS}
	case "reactions.add", "reactions.remove":
		m := s.find(c.ID, p.Get("timestamp"))
		if m == nil || m.Deleted {
			return failure("message_not_found")
		}
		name := p.Get("name")
		has := slices.Contains(m.Reactions[name], BotUser)
		if method == "reactions.add" {
			if has {
				return failure("already_reacted")
			}
			m.Reactions[name] = append(m.Reactions[name], BotUser)
		} else {
			if !has {
				return failure("no_reaction")
			}
			m.Reactions[name] = slices.DeleteFunc(m.Reactions[name], func(u string) bool { return u == BotUser })
		}
		s.touched()
		return reply{"ok": true}
	}
	return failure("unknown_method")
}

func raw(p url.Values, key string) json.RawMessage {
	if v := p.Get(key); v != "" {
		return json.RawMessage(v)
	}
	return nil
}

func (s *Slack) post(c *Channel, p url.Values) reply {
	if code := validBlocks(p); code != "" {
		return failure(code)
	}
	thread := p.Get("thread_ts")
	if thread != "" {
		if root := s.find(c.ID, thread); root == nil {
			return failure("thread_not_found")
		}
	}
	m := &Message{
		Channel: c.ID, TS: s.nextTS(), ThreadTS: thread, User: BotUser, BotID: BotID,
		Text: p.Get("text"), Blocks: raw(p, "blocks"), Attachments: raw(p, "attachments"), Metadata: raw(p, "metadata"),
		Reactions: map[string][]string{}, PostedAt: time.Now(),
	}
	m.Versions = []string{string(m.Blocks)}
	c.messages = append(c.messages, m)
	s.touched()
	s.sockets.message(c, m, "")
	return reply{"ok": true, "channel": c.ID, "ts": m.TS, "message": s.messageView(m, true)}
}

func (s *Slack) completeUpload(p url.Values) reply {
	var files []struct {
		ID    string `json:"id"`
		Title string `json:"title"`
	}
	if json.Unmarshal([]byte(p.Get("files")), &files) != nil {
		return failure("invalid_arguments")
	}
	c := s.channels[p.Get("channel_id")]
	if c == nil {
		return failure("channel_not_found")
	}
	m := &Message{Channel: c.ID, ThreadTS: p.Get("thread_ts"), User: BotUser, BotID: BotID, Text: p.Get("initial_comment"), Reactions: map[string][]string{}}
	views := []reply{}
	for _, ref := range files {
		f := s.uploads[ref.ID]
		if f == nil || f.Data == nil {
			return failure("file_not_found")
		}
		m.Files = append(m.Files, f)
	}
	if s.lateReads > 0 {
		s.lateShares = append(s.lateShares, lateShare{c, m, s.lateReads})
	} else {
		s.share(c, m)
	}
	for _, f := range m.Files {
		s.files[f.ID] = f
		delete(s.uploads, f.ID)
		views = append(views, s.fileView(f))
	}
	return reply{"ok": true, "files": views}
}

func (s *Slack) share(c *Channel, m *Message) {
	m.TS, m.PostedAt = s.nextTS(), time.Now()
	c.messages = append(c.messages, m)
	s.touched()
}

func (s *Slack) shareLate() {
	waiting := s.lateShares[:0]
	for _, l := range s.lateShares {
		if l.reads--; l.reads > 0 {
			waiting = append(waiting, l)
		} else {
			s.share(l.channel, l.message)
		}
	}
	s.lateShares = waiting
}

func (s *Slack) oauth(p url.Values, r *http.Request) reply {
	id, secret, basic := r.BasicAuth()
	if !basic {
		id, secret = p.Get("client_id"), p.Get("client_secret")
	}
	if id != ClientID {
		return failure("invalid_client_id")
	}
	if secret != ClientSecret {
		return failure("bad_client_secret")
	}
	if p.Get("code") != OAuthCode {
		return failure("invalid_code")
	}
	out := reply{
		"ok": true, "app_id": AppID, "authed_user": reply{"id": "U0E2EADMIN"}, "scope": scopes,
		"token_type": "bot", "access_token": BotToken, "bot_user_id": BotUser,
		"team": reply{"id": TeamID, "name": "E2E"}, "enterprise": nil, "is_enterprise_install": false,
	}
	maps.Copy(out, s.installed)
	return out
}

func (s *Slack) Installs(differences map[string]any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.installed = differences
}

func (s *Slack) replies(c *Channel, p url.Values) reply {
	s.shareLate()
	if !slices.Contains(c.Members, BotUser) {
		return failure("not_in_channel")
	}
	root := s.find(c.ID, p.Get("ts"))
	if root == nil {
		return failure("thread_not_found")
	}
	if root.ThreadTS != "" && root.ThreadTS != root.TS {
		root = s.find(c.ID, root.ThreadTS)
	}
	var rows []*Message
	count := 0
	for _, m := range c.messages {
		if m.ThreadTS == root.TS && m != root && !m.Deleted {
			rows = append(rows, m)
			count++
		}
	}
	if root.Deleted && count == 0 {
		return failure("thread_not_found")
	}
	include := p.Get("include_all_metadata") == "true" || p.Get("include_all_metadata") == "1"
	var rootView reply
	if root.Deleted {
		rootView = reply{"type": "message", "subtype": "tombstone", "user": "USLACKBOT", "text": "This message was deleted.", "hidden": true, "ts": root.TS, "thread_ts": root.TS, "reply_count": count}
	} else {
		rootView = s.messageView(root, include)
		if count > 0 {
			rootView["thread_ts"] = root.TS
			rootView["reply_count"] = count
		}
	}
	oldest, latest := p.Get("oldest"), p.Get("latest")
	inclusive := p.Get("inclusive") == "true" || p.Get("inclusive") == "1"
	views := []reply{rootView}
	for _, m := range rows {
		if within(m.TS, oldest, latest, inclusive) {
			views = append(views, s.messageView(m, include))
		}
	}
	return page(views, p)
}

func (s *Slack) history(c *Channel, p url.Values) reply {
	if !slices.Contains(c.Members, BotUser) {
		return failure("not_in_channel")
	}
	include := p.Get("include_all_metadata") == "true" || p.Get("include_all_metadata") == "1"
	inclusive := p.Get("inclusive") == "true" || p.Get("inclusive") == "1"
	views := []reply{}
	for i := len(c.messages) - 1; i >= 0; i-- {
		m := c.messages[i]
		if m.Deleted || (m.ThreadTS != "" && m.ThreadTS != m.TS) || !within(m.TS, p.Get("oldest"), p.Get("latest"), inclusive) {
			continue
		}
		v := s.messageView(m, include)
		count := 0
		for _, r := range c.messages {
			if r.ThreadTS == m.TS && !r.Deleted {
				count++
			}
		}
		if count > 0 {
			v["thread_ts"], v["reply_count"] = m.TS, count
		}
		views = append(views, v)
	}
	return page(views, p)
}

func within(ts, oldest, latest string, inclusive bool) bool {
	if oldest != "" && oldest != "0" && (compare(ts, oldest) < 0 || (!inclusive && ts == oldest)) {
		return false
	}
	if latest != "" && latest != "now" && (compare(ts, latest) > 0 || (!inclusive && ts == latest)) {
		return false
	}
	return true
}

func compare(a, b string) int {
	pad := func(v string) string {
		whole, frac, _ := strings.Cut(v, ".")
		return fmt.Sprintf("%020s.%-9s", whole, frac)
	}
	return strings.Compare(pad(a), pad(b))
}

func page(views []reply, p url.Values) reply {
	rows, next := onPage(views, p)
	return reply{"ok": true, "messages": rows, "has_more": next != "", "response_metadata": reply{"next_cursor": next}}
}

func onPage[T any](views []T, p url.Values) (rows []T, next string) {
	limit, _ := strconv.Atoi(p.Get("limit"))
	if limit <= 0 {
		limit = 100
	}
	start, _ := strconv.Atoi(p.Get("cursor"))
	end := min(start+limit, len(views))
	if end < len(views) {
		next = strconv.Itoa(end)
	}
	return views[min(start, end):end], next
}

func (s *Slack) ownChannels(p url.Values) reply {
	types := strings.Split(cmp.Or(p.Get("types"), "public_channel"), ",")
	views := []reply{}
	for _, id := range slices.Sorted(maps.Keys(s.channels)) {
		c := s.channels[id]
		kind := "public_channel"
		if c.Private {
			kind = "private_channel"
		}
		if c.Direct {
			kind = "im"
		}
		if slices.Contains(c.Members, BotUser) && slices.Contains(types, kind) && !(c.Archived && p.Get("exclude_archived") == "true") {
			views = append(views, channelView(c))
		}
	}
	rows, next := onPage(views, p)
	return reply{"ok": true, "channels": rows, "response_metadata": reply{"next_cursor": next}}
}

func (s *Slack) Files() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if id, ok := strings.CutPrefix(r.URL.Path, "/upload/v1/"); ok && r.Method == http.MethodPost {
			body, err := uploadBody(r)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			s.mu.Lock()
			defer s.mu.Unlock()
			f := s.uploads[id]
			if f == nil {
				http.NotFound(w, r)
				return
			}
			f.Data = body
			fmt.Fprintf(w, "OK - %d", len(body))
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+BotToken {
			http.Redirect(w, r, "https://e2e.slack.com/", http.StatusFound)
			return
		}
		parts := strings.Split(r.URL.Path, "/")
		if len(parts) < 4 || parts[1] != "files-pri" {
			http.NotFound(w, r)
			return
		}
		_, id, _ := strings.Cut(parts[2], "-")
		s.mu.Lock()
		defer s.mu.Unlock()
		p := url.Values{"file": {id}}
		s.calls = append(s.calls, Call{Method: "download", Params: p, At: time.Now()})
		if s.fault != nil {
			if fault := s.fault("download", p); fault != nil {
				writeFault(w, fault)
				return
			}
		}
		f := s.files[id]
		if f == nil || f.Deleted {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", f.MIME)
		w.Header().Set("Content-Length", strconv.Itoa(len(f.Data)))
		w.Write(f.Data)
	})
}

func uploadBody(r *http.Request) ([]byte, error) {
	if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/") {
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			return nil, err
		}
		for _, headers := range r.MultipartForm.File {
			file, err := headers[0].Open()
			if err != nil {
				return nil, err
			}
			defer file.Close()
			return io.ReadAll(file)
		}
	}
	return io.ReadAll(io.LimitReader(r.Body, 32<<20))
}
