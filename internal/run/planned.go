package run

import (
	"context"

	"github.com/jackc/pgx/v5"
)

func (t *Thread) Working(id string) bool {
	return t.last(func(r Run) bool { return r.ID == id && r.State == stateWorking }) != nil
}

func (t *Thread) Busy() bool {
	return t.last(func(r Run) bool { return r.State != stateDone }) != nil
}

func (t *Thread) Planned(ctx context.Context) (users []string, err error) {
	rows, err := t.tx.Query(ctx, "select r.user_id from followups f join runs r on r.id = f.run_id where r.conversation_id = $1", t.conversation)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func (t *Thread) CancelPlanned(ctx context.Context) error {
	_, err := t.tx.Exec(ctx, "delete from followups using runs r where r.id = run_id and r.conversation_id = $1", t.conversation)
	return err
}
