package run

import (
	"context"

	"lumi/internal/db"
)

func (t *Thread) Working(id string) bool {
	return t.last(func(r Run) bool { return r.ID == id && r.State == stateWorking }) != nil
}

func (t *Thread) Busy() bool {
	return t.last(func(r Run) bool { return r.State != stateDone }) != nil
}

func (t *Thread) Planned(ctx context.Context) (users []string, err error) {
	return db.Strings(ctx, t.tx, "select r.user_id from followups f join runs r on r.id = f.run_id where r.conversation_id = $1", t.conversation)
}

func (t *Thread) CancelPlanned(ctx context.Context) error {
	_, err := t.tx.Exec(ctx, "delete from followups using runs r where r.id = run_id and r.conversation_id = $1", t.conversation)
	return err
}
