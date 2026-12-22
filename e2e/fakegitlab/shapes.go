package fakegitlab

import (
	"fmt"
	"maps"
)

func with(defaults, given Object) Object {
	maps.Copy(defaults, given)
	return defaults
}

func text(o Object, name string) string {
	s, _ := o[name].(string)
	return s
}

func Person(id int, username string) Object {
	return Object{
		"id": id, "username": username, "name": "Person " + username, "state": "active", "locked": false,
		"avatar_url": "https://" + Host + "/uploads/-/system/user/avatar/" + fmt.Sprint(id) + "/avatar.png",
		"web_url":    "https://" + Host + "/" + username,
	}
}

func Milestone(id int, title string) Object {
	return Object{"id": id, "iid": 1, "project_id": 3, "title": title, "description": "Milestone text", "state": "active", "due_date": nil, "web_url": "https://" + Host + "/milestones/1"}
}

func project(given Object) Object {
	path := text(given, "path_with_namespace")
	return with(Object{
		"id": 81, "name": path, "name_with_namespace": path, "path": path, "default_branch": "main", "description": nil,
		"web_url": "https://" + Host + "/" + path, "http_url_to_repo": "https://" + Host + "/" + path + ".git", "ssh_url_to_repo": "git@" + Host + ":" + path + ".git",
		"readme_url": nil, "avatar_url": nil, "forks_count": 0, "star_count": 0, "visibility": "private", "archived": false,
		"created_at": "2024-01-10T08:00:00.000Z", "last_activity_at": "2026-12-01T08:00:00.000Z",
		"namespace": Object{"id": 5, "kind": "group", "full_path": "group"}, "runners_token": "GR1348941synthetic-runner-token",
	}, given)
}

func Issue(given Object) Object {
	return with(Object{
		"id": 9000 + given["iid"].(int), "project_id": 81, "title": "Issue", "description": nil, "state": "opened", "labels": []string{}, "type": "ISSUE",
		"created_at": "2026-11-01T08:00:00.000Z", "updated_at": "2026-11-02T08:00:00.000Z", "closed_at": nil, "closed_by": nil, "due_date": nil,
		"author": Person(1, "author"), "assignees": []Object{}, "assignee": nil, "milestone": nil, "confidential": false, "user_notes_count": 0, "upvotes": 0, "downvotes": 0,
		"web_url": fmt.Sprintf("https://%s/group/project/-/issues/%d", Host, given["iid"]), "time_stats": Object{"time_estimate": 0}, "references": Object{"full": fmt.Sprintf("group/project#%d", given["iid"])},
	}, given)
}

func MergeRequest(given Object) Object {
	return with(Object{
		"id": 7000 + given["iid"].(int), "project_id": 81, "title": "Change", "description": "", "state": "opened", "draft": false, "work_in_progress": false,
		"source_branch": "feature", "target_branch": "main", "source_project_id": 81, "target_project_id": 81, "labels": []string{},
		"created_at": "2026-11-01T08:00:00.000Z", "updated_at": "2026-11-02T08:00:00.000Z", "merged_at": nil, "closed_at": nil, "merged_by": nil,
		"author": Person(1, "author"), "assignees": []Object{}, "assignee": nil, "reviewers": []Object{}, "milestone": nil,
		"sha": "8888888888888888888888888888888888888888", "merge_commit_sha": nil, "squash_commit_sha": nil, "merge_status": "can_be_merged", "detailed_merge_status": "mergeable",
		"has_conflicts": false, "user_notes_count": 0, "upvotes": 0, "downvotes": 0, "squash": false, "time_stats": Object{"time_estimate": 0},
		"web_url": fmt.Sprintf("https://%s/group/project/-/merge_requests/%d", Host, given["iid"]), "references": Object{"full": fmt.Sprintf("group/project!%d", given["iid"])},
	}, given)
}

func Note(id int, body string) Object {
	return Object{
		"id": id, "type": nil, "body": body, "author": Person(2, "reviewer"), "system": false, "noteable_id": 7007, "noteable_type": "MergeRequest", "noteable_iid": 7, "project_id": 81,
		"created_at": "2026-11-02T08:00:00.000Z", "updated_at": "2026-11-02T08:00:00.000Z", "resolvable": false, "confidential": false, "internal": false, "commands_changes": Object{},
	}
}

func Diff(given Object) Object {
	path := text(given, "new_path")
	return with(Object{"old_path": path, "a_mode": "100644", "b_mode": "100644", "diff": "", "new_file": false, "renamed_file": false, "deleted_file": false, "generated_file": false, "collapsed": false, "too_large": false}, given)
}

func Commit(given Object) Object {
	return with(Object{
		"short_id": text(given, "id")[:8], "title": "Commit", "message": "Commit\n\nThe reason for it", "parent_ids": []string{"1111111111111111111111111111111111111111"},
		"author_name": "Author", "author_email": "author@example.com", "authored_date": "2026-11-01T08:00:00.000+00:00",
		"committer_name": "Author", "committer_email": "author@example.com", "committed_date": "2026-11-01T08:00:00.000+00:00", "created_at": "2026-11-01T08:00:00.000+00:00",
		"trailers": Object{}, "web_url": "https://" + Host + "/group/project/-/commit/" + text(given, "id"),
	}, given)
}

func Branch(name string, commit Object) Object {
	return Object{
		"name": name, "commit": commit, "merged": false, "protected": name == "main", "default": name == "main", "developers_can_push": false, "developers_can_merge": false, "can_push": false,
		"web_url": "https://" + Host + "/group/project/-/tree/" + name,
	}
}

func Tag(name string, created any, commit Object) Object {
	return Object{"name": name, "message": "Release " + name, "target": commit["id"], "commit": commit, "release": Object{"tag_name": name, "description": "Release notes"}, "protected": false, "created_at": created}
}

func Pipeline(given Object) Object {
	return with(Object{
		"iid": 1, "project_id": 81, "sha": "8888888888888888888888888888888888888888", "ref": "main", "status": "success", "source": "push",
		"created_at": "2026-11-01T08:00:00.000Z", "updated_at": "2026-11-01T08:10:00.000Z", "web_url": fmt.Sprintf("https://%s/group/project/-/pipelines/%v", Host, given["id"]),
		"before_sha": "0000000000000000000000000000000000000000", "tag": false, "yaml_errors": nil, "user": Person(1, "author"), "started_at": "2026-11-01T08:00:05.000Z", "finished_at": "2026-11-01T08:10:00.000Z",
		"duration": 595, "queued_duration": 5, "coverage": "81.5", "detailed_status": Object{"text": "Passed"},
	}, given)
}

func Job(given Object) Object {
	return with(Object{
		"name": "test", "stage": "test", "status": "success", "ref": "main", "tag": false, "coverage": nil, "allow_failure": false,
		"created_at": "2026-11-01T08:00:00.000Z", "started_at": "2026-11-01T08:00:05.000Z", "finished_at": "2026-11-01T08:05:00.000Z", "erased_at": nil, "duration": 295.25, "queued_duration": 5.0,
		"user": Person(1, "author"), "commit": Object{"id": "8888888888888888888888888888888888888888", "author_email": "author@example.com"}, "pipeline": Object{"id": 71, "project_id": 81, "status": "failed"},
		"web_url": fmt.Sprintf("https://%s/group/project/-/jobs/%v", Host, given["id"]), "artifacts": []Object{}, "runner": Object{"id": 1, "ip_address": "192.0.2.1"}, "tag_list": []string{},
	}, given)
}

func Deployment(given Object) Object {
	return with(Object{
		"iid": given["id"], "ref": "main", "sha": "8888888888888888888888888888888888888888", "status": "success",
		"created_at": "2026-11-01T08:00:00.000Z", "updated_at": "2026-11-01T08:10:00.000Z", "user": Person(1, "author"),
		"environment": Object{"id": 9, "name": "prod", "external_url": "https://shop.example.com"},
		"deployable": Object{
			"id": 712, "name": "deploy", "stage": "deploy", "status": "success", "ref": "main", "finished_at": "2026-11-01T08:09:00.000Z", "web_url": "https://" + Host + "/group/project/-/jobs/712",
			"user": Person(1, "author"), "commit": Object{"author_email": "author@example.com"}, "pipeline": Object{"id": 71, "sha": "8888888888888888888888888888888888888888", "status": "success"},
		},
	}, given)
}
