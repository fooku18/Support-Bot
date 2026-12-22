package slackapi

type sharing struct {
	External *bool `json:"is_ext_shared"`
	Pending  *bool `json:"is_pending_ext_shared"`
	Org      *bool `json:"is_org_shared"`
}

func (s sharing) Shared() bool {
	for _, flag := range []*bool{s.External, s.Pending, s.Org} {
		if flag == nil || *flag {
			return true
		}
	}
	return false
}
