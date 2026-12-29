package shim

import (
	"encoding/json"
	"strings"
	"testing"

	"lumi/internal/spec"
)

func TestContainersAndBuildsUseTheNetworkOfTheSandbox(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-11")
	extra := addition{container: []string{"-e", "A=1"}, build: []string{"--build-arg", "B=2"}}
	for given, want := range map[string]string{
		"run --rm -it -p 80:80 alpine sh -c x": "run --network host -e A=1 --rm -it -p 80:80 alpine sh -c x",
		"run --name db alpine --network none":  "run --network host -e A=1 --name db alpine --network none",
		"run -d --network=none alpine":         "run -e A=1 -d --network=none alpine",
		"-H x container create --net own i":    "-H x container create -e A=1 --net own i",
		"build -t x .":                         "build --network host --build-arg B=2 -t x .",
		"buildx build . --network none":        "buildx build --build-arg B=2 . --network none",
		"ps -a":                                "ps -a",
		"exec db run":                          "exec db run",
	} {
		if got := strings.Join(extra.apply(strings.Fields(given)), " "); got != want {
			t.Errorf("docker %s becomes %s, want %s", given, got, want)
		}
	}
	for given, want := range map[string]string{
		"compose -f a.yml --profile dev -p x up -d web":     "compose --profile dev -p proj --project-directory /dir -f /tmp/c.json up -d web",
		"compose --file=a.yml --ansi never run --rm web sh": "compose --ansi never -p proj --project-directory /dir -f /tmp/c.json run --rm web sh",
		"compose logs web":  "",
		"compose up --help": "",
		"run compose up":    "",
	} {
		got := ""
		if c, changes := composeCall(strings.Fields(given)); changes {
			got = strings.Join(c.resolved("proj", "/tmp/c.json", "/dir"), " ")
		}
		if got != want {
			t.Errorf("docker %s becomes %q, want %q", given, got, want)
		}
	}
}

func TestTheHostsWithoutAProxyAreJoined(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-45")
	set := Setting{Env: map[string]string{"NO_PROXY": "localhost,.svc,cost$1", "no_proxy": ".svc,other"}}
	for given, want := range map[string]string{
		`{}`:                "localhost,.svc,cost$$1,other,127.0.0.1,::1,db",
		`{"NO_PROXY":null}`: "localhost,.svc,cost$$1,other,127.0.0.1,::1,db",
		`{"NO_PROXY":"own, .svc","no_proxy":"db,lower"}`: "own,.svc,db,lower,localhost,cost$$1,other,127.0.0.1,::1",
	} {
		var env object
		if err := json.Unmarshal([]byte(given), &env); err != nil {
			t.Fatal(err)
		}
		if got := set.fill(env, []string{"db"}); got["NO_PROXY"] != want || got["no_proxy"] != want {
			t.Errorf("%s becomes %v, want %s twice", given, got, want)
		}
	}
}

func TestServicesOfAStackFindEachOther(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-11")
	var config object
	if err := json.Unmarshal([]byte(`{"name":"app","networks":{"default":{}},"services":{
		"web":{"image":"x","build":{"context":"/w","args":{"V":"1"}},"ports":[{"target":80,"published":"8080"}],"expose":["9000"],"links":["db:database"],"networks":{"default":{"aliases":["site"]}},"environment":{"NO_PROXY":"intern","HTTP_PROXY":null}},
		"db":{"image":"y","container_name":"main-db","network_mode":"bridge","extra_hosts":["web=10.0.0.1"],"mac_address":"02:00:00:00:00:01"},
		"job":{"image":"z","network_mode":"none","ports":[{"target":80}]}}}`), &config); err != nil {
		t.Fatal(err)
	}
	before := declared(config, []string{"web", "job"})
	joinSandbox(config, Setting{Env: map[string]string{"HTTP_PROXY": "http://egress:3128", "NX_TUI": "false"}, Shared: "/deps"})
	got, err := json.Marshal(config["services"])
	if err != nil {
		t.Fatal(err)
	}
	all := `localhost,127.0.0.1,::1,db,job,main-db,site,web`
	shared := `"volumes":[{"read_only":true,"source":"/deps","target":"/deps","type":"bind"}]`
	hosts := `"job=127.0.0.1","main-db=127.0.0.1","site=127.0.0.1"`
	want := `{"db":{"container_name":"main-db","environment":{"HTTP_PROXY":"http://egress:3128","NO_PROXY":"` + all + `","NX_TUI":"false","no_proxy":"` + all + `"},"extra_hosts":["web=10.0.0.1","db=127.0.0.1",` + hosts + `],"image":"y","network_mode":"host",` + shared + `},` +
		`"job":{"environment":{"HTTP_PROXY":"http://egress:3128","NO_PROXY":"` + all + `","NX_TUI":"false","no_proxy":"` + all + `"},"extra_hosts":["db=127.0.0.1",` + hosts + `,"web=127.0.0.1"],"image":"z","network_mode":"none",` + shared + `},` +
		`"web":{"build":{"args":{"HTTP_PROXY":"http://egress:3128","NO_PROXY":"` + all + `","NX_TUI":"false","V":"1","no_proxy":"` + all + `"},"context":"/w","network":"host"},"environment":{"HTTP_PROXY":null,"NO_PROXY":"intern,` + all + `","NX_TUI":"false","no_proxy":"intern,` + all + `"},` +
		`"expose":["9000"],"extra_hosts":["db=127.0.0.1",` + hosts + `,"web=127.0.0.1","database=127.0.0.1"],"image":"x","network_mode":"host",` + shared + `}}`
	if string(got) != want || config["networks"] != nil {
		t.Errorf("the services are\n%s\nwant\n%s", got, want)
	}
	now, err := running([]byte(`[{"State":{"Status":"running"},"Config":{"Labels":{"com.docker.compose.service":"web"},"ExposedPorts":{"80/tcp":{}}}},{"State":{"Status":"exited","ExitCode":3},"Config":{"Labels":{"com.docker.compose.service":"job"}}}]`), before)
	if err != nil {
		t.Fatal(err)
	}
	if got := report(now); !strings.Contains(got, "- job, exited with code 3: port 80\n- web, running: port 80 (published as 8080), 9000\nPORT CONFLICT: job, web all listen on 80.") {
		t.Errorf("the report says\n%s", got)
	}
}
