package gitlabapi

type Person struct {
	ID       int64  `json:"id"`
	Username string `json:"username"`
	Name     string `json:"name"`
}

type User struct {
	Person
	CommitEmail string `json:"commit_email"`
	PublicEmail string `json:"public_email"`
	Email       string `json:"email"`
	IsAdmin     bool   `json:"is_admin"`
}

type Token struct {
	ID     int64    `json:"id"`
	Scopes []string `json:"scopes"`
}

type Account struct {
	Person
	State string `json:"state"`
}

type Member struct {
	Account
	AccessLevel int    `json:"access_level"`
	Membership  string `json:"membership_state"`
}

const Developer = 30

const active = "active"

func (a Account) Active() bool { return a.State == active }

func (m Member) Level() int {
	if !m.Active() || m.Membership != "" && m.Membership != active {
		return 0
	}
	return m.AccessLevel
}

type Milestone struct {
	ID    int64  `json:"id"`
	Title string `json:"title"`
}

type Project struct {
	ID                int64  `json:"id"`
	PathWithNamespace string `json:"path_with_namespace"`
	Name              string `json:"name"`
	DefaultBranch     string `json:"default_branch,omitempty"`
	WebURL            string `json:"web_url"`
	Description       string `json:"description,omitempty"`
	Visibility        string `json:"visibility,omitempty"`
	LastActivityAt    string `json:"last_activity_at"`
	Archived          bool   `json:"archived,omitempty"`
}

type Issue struct {
	IID            int64      `json:"iid"`
	ProjectID      int64      `json:"project_id"`
	Title          string     `json:"title"`
	Description    string     `json:"description,omitempty"`
	State          string     `json:"state"`
	Labels         []string   `json:"labels,omitempty"`
	WebURL         string     `json:"web_url"`
	CreatedAt      string     `json:"created_at"`
	UpdatedAt      string     `json:"updated_at"`
	ClosedAt       string     `json:"closed_at,omitempty"`
	DueDate        string     `json:"due_date,omitempty"`
	Author         *Person    `json:"author,omitempty"`
	Assignees      []Person   `json:"assignees,omitempty"`
	Milestone      *Milestone `json:"milestone,omitempty"`
	Confidential   bool       `json:"confidential,omitempty"`
	UserNotesCount int        `json:"user_notes_count"`
}

type MergeRequest struct {
	IID                 int64      `json:"iid"`
	ProjectID           int64      `json:"project_id"`
	Title               string     `json:"title"`
	Description         string     `json:"description,omitempty"`
	State               string     `json:"state"`
	Draft               *bool      `json:"draft,omitempty"`
	SourceBranch        string     `json:"source_branch"`
	TargetBranch        string     `json:"target_branch"`
	SourceProjectID     int64      `json:"source_project_id,omitempty"`
	TargetProjectID     int64      `json:"target_project_id,omitempty"`
	SHA                 string     `json:"sha,omitempty"`
	WebURL              string     `json:"web_url"`
	CreatedAt           string     `json:"created_at"`
	UpdatedAt           string     `json:"updated_at"`
	MergedAt            string     `json:"merged_at,omitempty"`
	ClosedAt            string     `json:"closed_at,omitempty"`
	Labels              []string   `json:"labels,omitempty"`
	Author              *Person    `json:"author,omitempty"`
	Assignees           []Person   `json:"assignees,omitempty"`
	Reviewers           []Person   `json:"reviewers,omitempty"`
	Milestone           *Milestone `json:"milestone,omitempty"`
	DetailedMergeStatus string     `json:"detailed_merge_status,omitempty"`
	HasConflicts        *bool      `json:"has_conflicts,omitempty"`
	UserNotesCount      int        `json:"user_notes_count"`
}

type Note struct {
	ID          int64   `json:"id"`
	NoteableIID int64   `json:"noteable_iid,omitempty"`
	Body        string  `json:"body"`
	Author      *Person `json:"author,omitempty"`
	System      bool    `json:"system"`
	CreatedAt   string  `json:"created_at"`
	UpdatedAt   string  `json:"updated_at"`
}

type Diff struct {
	OldPath     string  `json:"old_path"`
	NewPath     string  `json:"new_path"`
	AMode       string  `json:"a_mode,omitempty"`
	BMode       string  `json:"b_mode,omitempty"`
	Diff        *string `json:"diff"`
	NewFile     bool    `json:"new_file"`
	RenamedFile bool    `json:"renamed_file"`
	DeletedFile bool    `json:"deleted_file"`
	Collapsed   bool    `json:"collapsed,omitempty"`
	TooLarge    bool    `json:"too_large,omitempty"`
}

type Commit struct {
	ID            string   `json:"id"`
	ShortID       string   `json:"short_id"`
	ProjectID     int64    `json:"project_id,omitempty"`
	Title         string   `json:"title"`
	Message       string   `json:"message,omitempty"`
	AuthorName    string   `json:"author_name,omitempty"`
	AuthorEmail   string   `json:"author_email,omitempty"`
	CreatedAt     string   `json:"created_at,omitempty"`
	CommittedDate string   `json:"committed_date,omitempty"`
	ParentIDs     []string `json:"parent_ids,omitempty"`
	WebURL        string   `json:"web_url,omitempty"`
}

type Branch struct {
	Name      string  `json:"name"`
	Default   bool    `json:"default"`
	Protected bool    `json:"protected"`
	Merged    bool    `json:"merged"`
	WebURL    string  `json:"web_url,omitempty"`
	Commit    *Commit `json:"commit,omitempty"`
}

type Tag struct {
	Name      string  `json:"name"`
	Message   string  `json:"message,omitempty"`
	CreatedAt string  `json:"created_at,omitempty"`
	Commit    *Commit `json:"commit,omitempty"`
}

type Pipeline struct {
	ID        int64    `json:"id"`
	SHA       string   `json:"sha,omitempty"`
	Ref       string   `json:"ref,omitempty"`
	Status    string   `json:"status,omitempty"`
	WebURL    string   `json:"web_url,omitempty"`
	CreatedAt string   `json:"created_at,omitempty"`
	UpdatedAt string   `json:"updated_at,omitempty"`
	Duration  *float64 `json:"duration,omitempty"`
	Coverage  any      `json:"coverage,omitempty"`
}

type Job struct {
	ID            int64    `json:"id"`
	Name          string   `json:"name,omitempty"`
	Stage         string   `json:"stage,omitempty"`
	Status        string   `json:"status"`
	Ref           string   `json:"ref,omitempty"`
	AllowFailure  bool     `json:"allow_failure,omitempty"`
	FailureReason string   `json:"failure_reason,omitempty"`
	WebURL        string   `json:"web_url,omitempty"`
	CreatedAt     string   `json:"created_at,omitempty"`
	StartedAt     string   `json:"started_at,omitempty"`
	FinishedAt    string   `json:"finished_at,omitempty"`
	Duration      *float64 `json:"duration,omitempty"`
}

type Entry struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Type string `json:"type"`
	Path string `json:"path"`
	Mode string `json:"mode"`
}

type File struct {
	FilePath     string `json:"file_path"`
	FileName     string `json:"file_name"`
	Size         int64  `json:"size"`
	Ref          string `json:"ref"`
	BlobID       string `json:"blob_id"`
	CommitID     string `json:"commit_id"`
	LastCommitID string `json:"last_commit_id"`
	Content      []byte `json:"content"`
}

type Blob struct {
	ProjectID int64  `json:"project_id"`
	Path      string `json:"path"`
	Filename  string `json:"filename,omitempty"`
	Ref       string `json:"ref"`
	StartLine int    `json:"startline,omitempty"`
	Data      string `json:"data"`
}

type Environment struct {
	Name string `json:"name"`
}

type DeployJob struct {
	ID         int64  `json:"id"`
	Status     string `json:"status"`
	FinishedAt string `json:"finished_at,omitempty"`
	WebURL     string `json:"web_url,omitempty"`
	Pipeline   *struct {
		ID int64 `json:"id"`
	} `json:"pipeline,omitempty"`
}

type Deployment struct {
	ID          int64        `json:"id"`
	IID         int64        `json:"iid"`
	Ref         string       `json:"ref"`
	SHA         string       `json:"sha"`
	Status      string       `json:"status"`
	CreatedAt   string       `json:"created_at"`
	UpdatedAt   string       `json:"updated_at"`
	User        *Person      `json:"user,omitempty"`
	Environment *Environment `json:"environment,omitempty"`
	Deployable  *DeployJob   `json:"deployable,omitempty"`
}

func (u User) Named() bool         { return u.ID > 0 }
func (t Token) Named() bool        { return t.ID > 0 }
func (m Member) Named() bool       { return m.ID > 0 }
func (p Project) Named() bool      { return p.ID > 0 }
func (i Issue) Named() bool        { return i.IID > 0 }
func (m MergeRequest) Named() bool { return m.IID > 0 }
func (n Note) Named() bool         { return n.ID > 0 }
func (d Diff) Named() bool         { return d.NewPath != "" }
func (c Commit) Named() bool       { return c.ID != "" }
func (b Branch) Named() bool       { return b.Name != "" }
func (t Tag) Named() bool          { return t.Name != "" }
func (p Pipeline) Named() bool     { return p.ID > 0 }
func (j Job) Named() bool          { return j.ID > 0 }
func (e Entry) Named() bool        { return e.Path != "" }
func (f File) Named() bool         { return f.FilePath != "" && f.Content != nil }
func (b Blob) Named() bool         { return b.Path != "" }
func (d Deployment) Named() bool   { return d.ID > 0 }
