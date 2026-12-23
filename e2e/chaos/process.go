package chaos

import (
	"regexp"
	"strings"
	"time"

	"lumi/e2e/world"
)

const selectHeld = `select (select count(*) from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())),
	(select count(*) from pg_stat_activity where datname = current_database() and state like 'idle in transaction%' and pid <> pg_backend_pid())`

func (v *verdict) held() (locks, transactions int) {
	if err := v.w.DB.QueryRow(v.ctx, selectHeld).Scan(&locks, &transactions); err != nil {
		v.w.T.Fatal(err)
	}
	return locks, transactions
}

func (v *verdict) ofTheProcess() {
	time.Sleep(3 * time.Second)
	if locks, transactions := v.held(); locks != 1 || transactions != 0 {
		v.wrong("weather", "%d locks are held and %d transactions are open, want the lock of the process alone", locks, transactions)
	}
	if heap := lives(v.process().Log()); len(heap) > 0 {
		v.note("live heap in MB after each collection: %v", heap)
	}
	worked := work(v.process().Dump())
	ended := v.await(v.ctx, 10*time.Second, func() bool {
		locks, _ := v.held()
		return locks == 0
	})
	if !ended {
		v.wrong("weather", "the ended process still holds its lock")
	}
	v.launch()
	fresh := v.process()
	if !v.await(v.ctx, 30*time.Second, func() bool { return ready(fresh) && v.w.Slack.Connected() }) {
		v.wrong("weather", "no new process works after the storm")
	}
	time.Sleep(time.Second)
	idle := work(fresh.Dump())
	for what, n := range worked {
		if n > idle[what] {
			v.wrong("weather", "%d goroutines of %s are left, a fresh process has %d", n, what, idle[what])
		}
	}
	v.note("goroutines after the storm: %v", worked)
}

var collected = regexp.MustCompile(`(?m)^gc \d+ @[^>]*->[^>]*->(\d+) MB`)

func lives(log string) (heap []string) {
	for _, one := range collected.FindAllStringSubmatch(log, -1) {
		heap = append(heap, one[1])
	}
	return heap
}

func ready(p *world.Process) bool { return strings.Contains(p.Log(), `"msg":"working"`) }

var ours = regexp.MustCompile(`(?m)^(?:created by )?(lumi/.*?)(?: in goroutine \d+|\([^()]*\))$`)

func work(dump string) map[string]int {
	out := map[string]int{}
	for block := range strings.SplitSeq(dump, "\n\n") {
		if found := ours.FindAllStringSubmatch(block, -1); strings.HasPrefix(block, "goroutine ") && len(found) > 0 {
			out[found[0][1]+" from "+found[len(found)-1][1]]++
		}
	}
	return out
}
