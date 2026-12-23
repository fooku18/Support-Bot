package db

import "context"

func (d *DB) MigrateTo(ctx context.Context, name, sql string) ([]string, error) {
	all, err := list()
	if err != nil {
		return nil, err
	}
	return d.apply(ctx, append(all, migration{name, sql}))
}
