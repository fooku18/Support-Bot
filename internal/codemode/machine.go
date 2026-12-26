package codemode

import (
	"cmp"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/experimental"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

const (
	longest       = 15 * time.Second
	scriptsAtOnce = 4
)

//go:embed quickjs/qjs-wasi.wasm
var quickjs []byte

type outcome struct {
	Success bool            `json:"success"`
	Result  json.RawMessage `json:"result,omitempty"`
	Logs    []string        `json:"logs,omitempty"`
	Error   *problem        `json:"error,omitempty"`
}

type problem struct {
	Name    string `json:"name"`
	Message string `json:"message"`
}

func (p *problem) Error() string { return p.Name + ": " + p.Message }

func failed(p *problem) *outcome { return &outcome{Error: p} }

type machine struct {
	runtime wazero.Runtime
	code    wazero.CompiledModule
	blocks  chan *block
}

var theMachine = sync.OnceValues(func() (*machine, error) {
	ctx := context.Background()
	m := &machine{
		runtime: wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfig().WithMemoryLimitPages(memoryPages).WithCloseOnContextDone(true).WithDebugInfoEnabled(false)),
		blocks:  make(chan *block, scriptsAtOnce),
	}
	for range scriptsAtOnce {
		one, err := reserve()
		if err != nil {
			return nil, err
		}
		m.blocks <- one
	}
	if _, err := wasi_snapshot_preview1.Instantiate(ctx, m.runtime); err != nil {
		return nil, err
	}
	var err error
	m.code, err = m.runtime.CompileModule(ctx, quickjs)
	return m, err
})

func started(ctx context.Context) (*machine, error) {
	ready := make(chan struct{})
	go func() {
		defer close(ready)
		theMachine()
	}()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-ready:
	}
	m, err := theMachine()
	if err != nil {
		return nil, fmt.Errorf("the interpreter for scripts does not start: %w", err)
	}
	return m, nil
}

func run(ctx context.Context, limit time.Duration, program string, functions map[string]string, do read) (*outcome, error) {
	m, err := started(ctx)
	if err != nil {
		return nil, err
	}
	var memory *block
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case memory = <-m.blocks:
	}
	defer func() {
		memory.empty()
		m.blocks <- memory
	}()
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	ctx, cancel := context.WithTimeoutCause(ctx, limit, &problem{"TimeoutError", fmt.Sprintf("Code Mode execution timed out after %dms", limit.Milliseconds())})
	defer cancel()
	b := newBridge(ctx, stop, do)
	err = m.interpret(ctx, memory, b, program, functions)
	if cause := context.Cause(ctx); cause != nil {
		err = cause
	}
	cancel()
	b.calls.Wait()
	if p, ok := errors.AsType[*problem](err); ok {
		b.done, err = failed(p), nil
	}
	if err == nil && b.done.Error != tooLarge {
		b.done.Logs = b.logs
	}
	return b.done, err
}

func (m *machine) interpret(ctx context.Context, memory *block, b *bridge, program string, functions map[string]string) error {
	code, err := javascript(ctx, program)
	if err != nil {
		return err
	}
	if err := b.begin(code, functions); err != nil {
		return err
	}
	var complaints beginning
	ctx = experimental.WithMemoryAllocator(ctx, experimental.MemoryAllocatorFunc(func(_, _ uint64) experimental.LinearMemory { return memory }))
	module, err := m.runtime.InstantiateModule(ctx, m.code, wazero.NewModuleConfig().WithName("").WithSysWalltime().
		WithStdin(b).WithStdout(b).WithStderr(&complaints).WithArgs("qjs", "-m", "-e", guest))
	if module != nil {
		module.Close(ctx)
	}
	why, _, _ := strings.Cut(cmp.Or(complaints.text, fmt.Sprint(err)), "\n")
	switch {
	case strings.Contains(why, noMemory) || (b.done != nil && b.done.Error != nil && b.done.Error.Message == noMemory):
		return &problem{"RangeError", "the script needs more than 64 MiB of memory; keep only the data you need"}
	case b.done != nil:
		return nil
	}
	return &problem{"Error", "the script ended without a result (" + why + "); return plain, flat data"}
}

const noMemory = "out of memory"

type beginning struct{ text string }

func (b *beginning) Write(p []byte) (int, error) {
	const most = 2000
	b.text += string(p[:min(len(p), most-len(b.text))])
	return len(p), nil
}
