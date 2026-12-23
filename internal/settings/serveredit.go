package settings

import (
	"context"
	"errors"
	"strconv"

	"github.com/jackc/pgx/v5"
)

var ErrOtherRevision = conflict("Send expectedConfigRevision as you read it from this MCP server. It is missing, or the server changed in the meantime: read it again and repeat the change.")

type ServerEdit struct {
	Made        int64
	Connection  Edit
	Permissions *Permissions
	Hints       map[string]string
	NewChannels *bool
	ForMembers  *bool
}

func (c Connection) Revision(s Server) int64 {
	tools := make([]any, 0, len(s.Tools))
	for _, t := range s.Tools {
		tools = append(tools, []any{t.Name, t.Shown(), t.Allowed, t.Denied})
	}
	n, _ := strconv.ParseInt(fingerprint([]any{c.ID, c.Version, c.Label, c.Note, c.Enabled, s.Auto, tools})[:12], 16, 64)
	return n
}

func (s *Store) EditServer(ctx context.Context, actor, team, id string, kind Kind, e ServerEdit) (Connection, error) {
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		if id != "" {
			c, err := connection(ctx, tx, " for update of c", team, id)
			if err != nil {
				return err
			}
			now, err := servers(ctx, tx, " for update", id)
			if err != nil {
				return err
			}
			if c.Revision(now[id]) != e.Made {
				return ErrOtherRevision
			}
		}
		saved, err := s.saveConnection(ctx, tx, actor, team, id, kind, e.Connection)
		if err != nil && !errors.Is(err, errUnchanged) {
			return err
		}
		same := err != nil
		id = saved
		var changes []serverChange
		if e.Permissions != nil {
			changes = append(changes, permit(*e.Permissions))
		}
		if e.Hints != nil {
			changes = append(changes, hintAll(e.Hints))
		}
		if e.NewChannels != nil {
			changes = append(changes, giveToNew(*e.NewChannels))
		}
		if e.ForMembers != nil {
			changes = append(changes, openToMembers(*e.ForMembers))
		}
		for _, do := range changes {
			err := applyToServer(ctx, tx, actor, team, id, do)
			if err != nil && !errors.Is(err, errUnchanged) {
				return err
			}
			same = same && err != nil
		}
		if same {
			return errUnchanged
		}
		return nil
	})
	if err != nil {
		return Connection{}, err
	}
	return s.Connection(ctx, team, id)
}
