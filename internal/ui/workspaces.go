package ui

import (
	"lumi/internal/settings"
)

const workspaces = "/workspaces"

func (u *UI) addWorkspaces() {
	u.link(everywhere, member, "Workspaces", workspaces, "workspaces")
	u.on("GET /workspaces", member, u.workspaces)
	u.on("POST /workspaces/{team}/delete", admin, u.removeWorkspace)
}

func (u *UI) workspaces(v *visit) error {
	all, err := u.Settings.Workspaces(v.Context())
	if err != nil {
		return err
	}
	return v.show("workspaces", page{Title: "Workspaces", Sub: "Open a workspace to choose its channels.", Data: all})
}

func (u *UI) removeWorkspace(v *visit) error {
	if err := u.Settings.RemoveWorkspace(v.Context(), v.Actor(), v.Workspace.TeamID); err != nil {
		return err
	}
	u.directory.forget(v.Workspace.TeamID)
	return v.done(workspaces, "Workspace "+shown(v.Workspace)+" removed.")
}

func shown(w settings.Workspace) string {
	if w.Name != "" {
		return w.Name
	}
	return w.TeamID
}

func (v *visit) base() string { return workspaces + "/" + v.Workspace.TeamID }
