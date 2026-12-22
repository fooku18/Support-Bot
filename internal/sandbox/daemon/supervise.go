//go:build linux

package daemon

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

const (
	setSubreaper  = 36
	limitProcs    = 6
	mostProcesses = 3000
	termPatience  = 5 * time.Second
	verdictFile   = 3
)

func Supervise(args []string) (int, error) {
	if len(args) < 2 {
		return 1, errors.New("usage: lumi sandbox-run <user> <command> [arguments]")
	}
	user, err := strconv.Atoi(args[0])
	if err != nil {
		return 1, err
	}
	if _, _, errno := syscall.RawSyscall6(syscall.SYS_PRCTL, setSubreaper, 1, 0, 0, 0, 0); errno != 0 {
		return 1, fmt.Errorf("become the parent of every process of the command: %w", errno)
	}
	syscall.CloseOnExec(verdictFile)
	path, err := exec.LookPath(args[1])
	if err != nil {
		return 1, err
	}
	terminate := make(chan os.Signal, 1)
	signal.Notify(terminate, syscall.SIGTERM, syscall.SIGINT)
	attr := &syscall.ProcAttr{Env: os.Environ(), Files: []uintptr{0, 1, 2}, Sys: &syscall.SysProcAttr{Setsid: true}}
	if os.Getuid() == 0 {
		attr.Sys.Credential = &syscall.Credential{Uid: uint32(user), Gid: uint32(user)}
	}
	syscall.Setrlimit(limitProcs, &syscall.Rlimit{Cur: mostProcesses, Max: mostProcesses})
	syscall.Setrlimit(syscall.RLIMIT_CORE, &syscall.Rlimit{})
	os.WriteFile("/proc/self/oom_score_adj", []byte("800"), 0)
	child, err := syscall.ForkExec(path, args[1:], attr)
	os.WriteFile("/proc/self/oom_score_adj", []byte("0"), 0)
	if err != nil {
		return 1, err
	}
	exited, nobody := make(chan syscall.WaitStatus, 1), make(chan struct{})
	go func() {
		for {
			var status syscall.WaitStatus
			pid, err := syscall.Wait4(-1, &status, 0, nil)
			switch {
			case errors.Is(err, syscall.EINTR):
			case err != nil:
				close(nobody)
				return
			case pid == child:
				exited <- status
			}
		}
	}()
	var status syscall.WaitStatus
	over := false
	select {
	case status = <-exited:
		over = true
	case <-terminate:
	}
	signalAll(syscall.SIGTERM)
	select {
	case <-nobody:
	case <-time.After(termPatience):
		for gone := false; !gone; {
			signalAll(syscall.SIGSTOP)
			signalAll(syscall.SIGKILL)
			select {
			case <-nobody:
				gone = true
			case <-time.After(20 * time.Millisecond):
			}
		}
	}
	if !over {
		status = <-exited
	}
	v := verdict{Exit: status.ExitStatus()}
	if status.Signaled() {
		v = verdict{Exit: 128 + int(status.Signal()), Signal: status.Signal().String()}
	}
	json.NewEncoder(os.NewFile(verdictFile, "verdict")).Encode(v)
	return 0, nil
}

func signalAll(s syscall.Signal) {
	parents := map[int]int{}
	entries, _ := os.ReadDir("/proc")
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		stat, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		fields := bytes.Fields(stat[bytes.LastIndexByte(stat, ')')+1:])
		if len(fields) > 1 {
			parents[pid], _ = strconv.Atoi(string(fields[1]))
		}
	}
	self := os.Getpid()
	for pid := range parents {
		for at, steps := parents[pid], 0; at > 1 && steps < len(parents); at, steps = parents[at], steps+1 {
			if at == self {
				syscall.Kill(pid, s)
				break
			}
		}
	}
}
