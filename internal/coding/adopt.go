package coding

import (
	"context"

	"github.com/jackc/pgx/v5"
)

const pushedOver = "somebody pushed to the branch of the merge request"

func (s *Service) Adopt(ctx context.Context, conversation, project, base, head string) error {
	p := s.place(conversation)
	if err := p.lock(ctx); err != nil {
		return err
	}
	defer p.unlock()
	one, err := s.load(ctx, conversation)
	if err != nil {
		return err
	}
	c, err := one.checkout(project)
	if err != nil {
		return err
	}
	who, err := one.newest(ctx)
	if err != nil {
		return err
	}
	work, bundle, err := s.Depot.Adopt(ctx, one.remote(who, c.ProjectID, c.URL), c.Branch, base, head)
	if err != nil {
		return err
	}
	defer work.Close()
	if one.row.Name != "" {
		if err := one.gone(ctx, pushedOver); err != nil {
			return err
		}
	}
	changes, tree := work.Commit, work.Tree
	if len(work.Changes) == 0 {
		changes, tree, bundle = "", "", nil
	}
	return s.DB.Tx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "update checkouts set base = $3, changes = $4, tree = $5, bundle = $6, placed = '', problem = '' where conversation_id = $1 and name = $2", conversation, c.Name, base, changes, tree, bundle); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "update publications set base = $3, tree = $4, adopted = $5 where conversation_id = $1 and project_id = $2", conversation, c.ProjectID, base, tree, head)
		return err
	})
}
