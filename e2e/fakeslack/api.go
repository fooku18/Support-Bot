package fakeslack

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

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
	var fault *Fault
	if s.fault != nil {
		fault = s.fault(method, p)
	}
	if fault != nil && !fault.AfterEffect {
		writeFault(w, fault)
		return
	}
	out := s.dispatch(method, p, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), r)
	if fault != nil {
		writeFault(w, fault)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(out)
}

func writeFault(w http.ResponseWriter, f *Fault) {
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
		rows := []reply{}
		for _, id := range slices.Sorted(maps.Keys(s.channels)) {
			if c := s.channels[id]; slices.Contains(c.Members, BotUser) && !c.Archived {
				rows = append(rows, channelView(c))
			}
		}
		return reply{"ok": true, "channels": rows, "response_metadata": reply{"next_cursor": ""}}
	case "views.open", "views.update":
		s.views = append(s.views, View{TriggerID: p.Get("trigger_id"), View: json.RawMessage(p.Get("view"))})
		s.touched()
		return reply{"ok": true, "view": reply{"id": s.nextID("V")}}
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
		return reply{"ok": true, "members": slices.Clone(c.Members), "response_metadata": reply{"next_cursor": ""}}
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
		if !member && c.Private {
			return failure("not_in_channel")
		}
		return s.post(c, p)
	case "chat.postEphemeral":
		s.ephemerals = append(s.ephemerals, Ephemeral{Channel: c.ID, User: p.Get("user"), ThreadTS: p.Get("thread_ts"), Text: p.Get("text"), Blocks: raw(p, "blocks"), At: time.Now()})
		s.touched()
		return reply{"ok": true, "message_ts": s.nextTS()}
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
		if p.Has("blocks") {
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

func validBlocks(p url.Values) string {
	if !p.Has("blocks") {
		if len(p.Get("text")) == 0 {
			return "no_text"
		}
		return ""
	}
	var blocks []map[string]any
	if json.Unmarshal([]byte(p.Get("blocks")), &blocks) != nil {
		return "invalid_blocks_format"
	}
	if len(blocks) > 50 {
		return "invalid_blocks"
	}
	total := 0
	for _, b := range blocks {
		if b["type"] == "markdown" {
			text, _ := b["text"].(string)
			total += len([]rune(text))
		}
		if b["type"] == "section" {
			if t, ok := b["text"].(map[string]any); ok {
				if text, _ := t["text"].(string); len([]rune(text)) > 3000 {
					return "invalid_blocks"
				}
			}
		}
	}
	if total > 12000 {
		return "msg_blocks_too_long"
	}
	return ""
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
	m := &Message{Channel: c.ID, TS: s.nextTS(), ThreadTS: p.Get("thread_ts"), User: BotUser, BotID: BotID, Text: p.Get("initial_comment"), Reactions: map[string][]string{}, PostedAt: time.Now()}
	views := []reply{}
	for _, ref := range files {
		f := s.uploads[ref.ID]
		if f == nil || f.Data == nil {
			return failure("file_not_found")
		}
		s.files[f.ID] = f
		m.Files = append(m.Files, f)
	}
	c.messages = append(c.messages, m)
	for _, f := range m.Files {
		views = append(views, s.fileView(f))
	}
	s.touched()
	return reply{"ok": true, "files": views}
}

func (s *Slack) oauth(p url.Values, r *http.Request) reply {
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte(ClientID+":"+ClientSecret))
	if r.Header.Get("Authorization") != want {
		return failure("invalid_client_id")
	}
	if p.Get("code") != OAuthCode {
		return failure("invalid_code")
	}
	return reply{
		"ok": true, "app_id": AppID, "authed_user": reply{"id": "U0E2EADMIN"}, "scope": "chat:write,app_mentions:read,channels:history,channels:read,files:read,files:write,groups:history,groups:read,reactions:write,users:read,users:read.email,search:read.public",
		"token_type": "bot", "access_token": BotToken, "bot_user_id": BotUser,
		"team": reply{"id": TeamID, "name": "E2E"}, "enterprise": nil, "is_enterprise_install": false,
	}
}

func (s *Slack) search(p url.Values) reply {
	query := strings.ToLower(p.Get("query"))
	rows := []reply{}
	for _, id := range slices.Sorted(maps.Keys(s.channels)) {
		c := s.channels[id]
		if c.Private {
			continue
		}
		for _, m := range c.messages {
			if !m.Deleted && strings.Contains(strings.ToLower(m.Text), query) {
				rows = append(rows, reply{"author_user_id": m.User, "team_id": TeamID, "channel_id": c.ID, "channel_name": c.Name, "message_ts": m.TS, "content": m.Text, "permalink": Permalink(c.ID, m.TS, m.ThreadTS), "is_author_bot": m.BotID != ""})
			}
		}
	}
	return reply{"ok": true, "results": reply{"messages": rows}, "response_metadata": reply{"next_cursor": ""}}
}

func userView(u *User) reply {
	return reply{
		"id": u.ID, "team_id": u.Team, "name": u.Name, "real_name": u.RealName, "deleted": u.Deleted, "is_bot": u.Bot,
		"is_restricted": u.Guest, "is_ultra_restricted": false, "tz": "Europe/Berlin", "tz_label": "Central European Time", "tz_offset": 3600,
		"profile": reply{"display_name": u.Name, "real_name": u.RealName, "email": u.Email},
	}
}

func channelView(c *Channel) reply {
	member := slices.Contains(c.Members, BotUser)
	return reply{
		"id": c.ID, "name": c.Name, "name_normalized": c.Name, "is_channel": !c.Private, "is_group": c.Private, "is_im": false, "is_mpim": false,
		"is_private": c.Private, "is_archived": c.Archived, "is_member": member, "is_general": false, "is_shared": c.Shared, "is_ext_shared": c.Shared,
		"is_org_shared": false, "is_pending_ext_shared": false, "is_read_only": false, "context_team_id": TeamID, "shared_team_ids": []string{TeamID},
		"num_members": len(c.Members), "topic": reply{"value": c.Topic}, "purpose": reply{"value": ""},
	}
}

func (s *Slack) fileView(f *File) reply {
	name := url.PathEscape(f.Name)
	return reply{
		"id": f.ID, "name": f.Name, "title": f.Name, "mimetype": f.MIME, "filetype": extension(f.Name), "pretty_type": extension(f.Name),
		"mode": "hosted", "is_external": false, "external_type": "", "file_access": "visible", "size": len(f.Data), "user": f.User, "user_team": TeamID, "editable": false,
		"url_private":          fmt.Sprintf("https://files.slack.com/files-pri/%s-%s/%s", TeamID, f.ID, name),
		"url_private_download": fmt.Sprintf("https://files.slack.com/files-pri/%s-%s/download/%s", TeamID, f.ID, name),
		"permalink":            fmt.Sprintf("https://e2e.slack.com/files/%s/%s/%s", f.User, f.ID, name),
		"created":              1700000000, "timestamp": 1700000000, "is_public": true, "public_url_shared": false,
		"channels": s.channelsOf(f), "shares": s.shares(f),
	}
}

func (s *Slack) channelsOf(f *File) []string {
	out := []string{}
	for _, id := range slices.Sorted(maps.Keys(s.channels)) {
		for _, m := range s.channels[id].messages {
			if slices.Contains(m.Files, f) && !m.Deleted {
				out = append(out, id)
				break
			}
		}
	}
	return out
}

func (s *Slack) shares(f *File) reply {
	public := reply{}
	for _, id := range s.channelsOf(f) {
		rows := []reply{}
		for _, m := range s.channels[id].messages {
			if slices.Contains(m.Files, f) && !m.Deleted {
				rows = append(rows, reply{"ts": m.TS, "thread_ts": m.ThreadTS, "channel_name": s.channels[id].Name, "team_id": TeamID})
			}
		}
		public[id] = rows
	}
	return reply{"public": public}
}

func extension(name string) string {
	if i := strings.LastIndexByte(name, '.'); i >= 0 {
		return strings.ToLower(name[i+1:])
	}
	return "text"
}

func (s *Slack) messageView(m *Message, metadata bool) reply {
	v := reply{"type": "message", "ts": m.TS, "text": m.Text, "team": TeamID}
	if m.User != "" {
		v["user"] = m.User
	}
	if m.BotID != "" {
		v["bot_id"] = m.BotID
		v["app_id"] = AppID
		v["bot_profile"] = reply{"id": m.BotID, "app_id": AppID, "name": "lumi", "team_id": TeamID}
	}
	if m.ThreadTS != "" {
		v["thread_ts"] = m.ThreadTS
	}
	if len(m.Blocks) > 0 {
		v["blocks"] = m.Blocks
	}
	if len(m.Attachments) > 0 {
		v["attachments"] = m.Attachments
	}
	if metadata && len(m.Metadata) > 0 {
		v["metadata"] = m.Metadata
	}
	if m.Edited {
		v["edited"] = reply{"user": m.User, "ts": m.TS}
	}
	if len(m.Files) > 0 {
		files := []reply{}
		for _, f := range m.Files {
			if f.Deleted {
				files = append(files, reply{"id": f.ID, "mode": "tombstone"})
				continue
			}
			files = append(files, s.fileView(f))
		}
		v["files"] = files
		v["upload"] = false
	}
	if len(m.Reactions) > 0 {
		list := []reply{}
		for _, name := range slices.Sorted(maps.Keys(m.Reactions)) {
			if users := m.Reactions[name]; len(users) > 0 {
				list = append(list, reply{"name": name, "users": users, "count": len(users)})
			}
		}
		v["reactions"] = list
	}
	return v
}

func (s *Slack) replies(c *Channel, p url.Values) reply {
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
	limit, _ := strconv.Atoi(p.Get("limit"))
	if limit <= 0 {
		limit = 100
	}
	start, _ := strconv.Atoi(p.Get("cursor"))
	end := min(start+limit, len(views))
	start = min(start, end)
	next := ""
	if end < len(views) {
		next = strconv.Itoa(end)
	}
	return reply{"ok": true, "messages": views[start:end], "has_more": next != "", "response_metadata": reply{"next_cursor": next}}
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
