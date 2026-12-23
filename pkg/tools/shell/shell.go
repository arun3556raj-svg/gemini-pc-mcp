package shell

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Waddah0-0/gemini-pc-mcp/internal/platform"
	"github.com/Waddah0-0/gemini-pc-mcp/internal/policy"
	"github.com/Waddah0-0/gemini-pc-mcp/pkg/tools"
)

// Register adds shell, interactive session, and process management tools to the MCP server.
func Register(srv *mcp.Server, deps tools.Dependencies) {
	registerShellExec(srv, deps)
	registerInteractiveSessions(srv, deps)
	registerProcessList(srv, deps)
	registerProcessKill(srv, deps)
}

type shellExecInput struct {
	Command    string            `json:"command" jsonschema:"The shell command to execute on the host computer"`
	Shell      string            `json:"shell,omitempty" jsonschema:"Optional shell to use: powershell (default on Windows), pwsh, cmd, or sh"`
	Cwd        string            `json:"cwd,omitempty" jsonschema:"Optional working directory for the command"`
	TimeoutSec int               `json:"timeout_sec,omitempty" jsonschema:"Optional execution timeout in seconds (default from config, max 600)"`
	Env        map[string]string `json:"env,omitempty" jsonschema:"Optional extra environment variables to inject"`
}

type shellExecOutput struct {
	ExitCode      int    `json:"exit_code"`
	Stdout        string `json:"stdout"`
	Stderr        string `json:"stderr"`
	TimedOut      bool   `json:"timed_out"`
	Truncated     bool   `json:"truncated,omitempty"`
	FullOutputLog string `json:"full_output_log,omitempty"`
	DurationMs    int64  `json:"duration_ms"`
}

func registerShellExec(srv *mcp.Server, deps tools.Dependencies) {
	tools.Register(srv, deps, &mcp.Tool{
		Name:        "shell_exec",
		Title:       "Execute Shell Command",
		Description: "Execute a command in PowerShell, cmd, or sh on the host computer and return stdout, stderr, and exit code.",
		Annotations: &mcp.ToolAnnotations{
			Title:           "Execute Shell Command",
			ReadOnlyHint:    false,
			DestructiveHint: tools.BoolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   tools.BoolPtr(true),
		},
	}, func(ctx context.Context, in shellExecInput) (shellExecOutput, error) {
		var out shellExecOutput
		if strings.TrimSpace(in.Command) == "" {
			return out, errors.New("command is required")
		}
		if err := deps.Policy.CheckCommand(in.Command); err != nil {
			return out, err
		}
		effectiveCwd, err := deps.Policy.CheckShellCwd(in.Cwd)
		if err != nil {
			return out, err
		}

		maxBytes := deps.Policy.Config().MaxOutputBytes
		if deps.Policy.ShellStrictMode() {
			return runStrictAllowlisted(ctx, deps, in, effectiveCwd, maxBytes)
		}

		timeoutSec := in.TimeoutSec
		if timeoutSec <= 0 {
			timeoutSec = deps.Policy.Config().DefaultShellTimeoutSec
		}
		if timeoutSec > 600 {
			timeoutSec = 600
		}

		execCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
		defer cancel()

		bin, args := resolveShell(in.Shell, in.Command)
		cmd := exec.CommandContext(execCtx, bin, args...)
		if effectiveCwd != "" {
			cmd.Dir = effectiveCwd
		}
		if len(in.Env) > 0 {
			env := os.Environ()
			for k, v := range in.Env {
				env = append(env, k+"="+v)
			}
			cmd.Env = env
		}

		var stdoutBuf, stderrBuf bytes.Buffer
		cmd.Stdout = &stdoutBuf
		cmd.Stderr = &stderrBuf

		start := time.Now()
		err = cmd.Run()
		out.DurationMs = time.Since(start).Milliseconds()

		if errors.Is(execCtx.Err(), context.DeadlineExceeded) {
			out.TimedOut = true
			out.ExitCode = -1
		} else if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				out.ExitCode = exitErr.ExitCode()
			} else {
				return out, fmt.Errorf("failed to start shell %q: %w", bin, err)
			}
		}

		stdoutStr, trunc1, log1 := truncateOutput(stdoutBuf.String(), maxBytes, "stdout")
		stderrStr, trunc2, log2 := truncateOutput(stderrBuf.String(), maxBytes/2, "stderr")
		out.Stdout = stdoutStr
		out.Stderr = stderrStr
		out.Truncated = trunc1 || trunc2
		if log1 != "" {
			out.FullOutputLog = log1
		} else if log2 != "" {
			out.FullOutputLog = log2
		}

		return out, nil
	})
}

var dangerousGitFlags = map[string]struct{}{
	"-c":             {},
	"-C":             {},
	"--config-env":   {},
	"--exec-path":    {},
	"--git-dir":      {},
	"--work-tree":    {},
	"--upload-pack":  {},
	"--receive-pack": {},
	"--output":       {},
	"--ext-diff":     {},
	"--no-index":     {},
}

func runStrictAllowlisted(ctx context.Context, deps tools.Dependencies, in shellExecInput, effectiveCwd string, maxBytes int) (shellExecOutput, error) {
	var out shellExecOutput
	if req := strings.ToLower(strings.TrimSpace(in.Shell)); req != "" && req != "allowlist" {
		return out, fmt.Errorf("%w: shell override %q blocked in strict allowlist mode", policy.ErrCmdDenied, in.Shell)
	}
	if len(in.Env) > 0 {
		return out, fmt.Errorf("%w: env overrides blocked in strict allowlist mode", policy.ErrCmdDenied)
	}
	tokens, err := policy.SplitShellTokens(in.Command)
	if err != nil {
		return out, err
	}
	rule, ok := deps.Policy.MatchShellAllowlist(tokens)
	if !ok {
		return out, fmt.Errorf("%w: command not in policy.shell_allowlist", policy.ErrCmdDenied)
	}
	for _, arg := range tokens[1:] {
		if err := deps.Policy.CheckShellArgPath(effectiveCwd, arg); err != nil {
			return out, err
		}
	}

	head := strings.ToLower(strings.TrimSuffix(strings.TrimSuffix(strings.TrimSuffix(tokens[0], ".exe"), ".EXE"), ".cmd"))
	start := time.Now()

	// Safe native Go built-ins (never spawn cmd.exe / powershell.exe / sh).
	switch head {
	case "du", "topfiles", "recyclebin":
		return runDiskBuiltin(ctx, deps, head, tokens, effectiveCwd, maxBytes, nil)
	case "pwd":
		if len(tokens) != 1 {
			return out, fmt.Errorf("%w: pwd takes no arguments", policy.ErrCmdDenied)
		}
		out.Stdout = effectiveCwd + "\n"
		out.DurationMs = time.Since(start).Milliseconds()
		return out, nil
	case "date":
		if len(tokens) != 1 {
			return out, fmt.Errorf("%w: date takes no arguments", policy.ErrCmdDenied)
		}
		out.Stdout = time.Now().Format(time.RFC3339) + "\n"
		out.DurationMs = time.Since(start).Milliseconds()
		return out, nil
	case "echo":
		out.Stdout = strings.Join(tokens[1:], " ") + "\n"
		out.DurationMs = time.Since(start).Milliseconds()
		return out, nil
	case "ls", "dir":
		target := effectiveCwd
		if len(tokens) > 2 {
			return out, fmt.Errorf("%w: %s accepts at most one path argument", policy.ErrCmdDenied, head)
		}
		if len(tokens) == 2 {
			arg := tokens[1]
			if !filepath.IsAbs(arg) {
				target = filepath.Join(effectiveCwd, arg)
			} else {
				target = arg
			}
			if err := deps.Policy.CheckPath(target, false); err != nil {
				return out, err
			}
		}
		entries, readErr := os.ReadDir(target)
		out.DurationMs = time.Since(start).Milliseconds()
		if readErr != nil {
			out.ExitCode = 1
			out.Stderr = readErr.Error() + "\n"
			return out, nil
		}
		var b strings.Builder
		for _, e := range entries {
			kind := "FILE"
			if e.IsDir() {
				kind = "DIR "
			}
			info, infoErr := e.Info()
			size := int64(0)
			if infoErr == nil {
				size = info.Size()
			}
			fmt.Fprintf(&b, "%s %10d  %s\n", kind, size, e.Name())
		}
		out.Stdout, out.Truncated, out.FullOutputLog = truncateOutput(b.String(), maxBytes, "stdout")
		return out, nil
	case "cat", "type":
		if len(tokens) < 2 {
			return out, fmt.Errorf("%w: %s requires a file path inside allowed_paths", policy.ErrCmdDenied, head)
		}
		var b strings.Builder
		for _, arg := range tokens[1:] {
			target := arg
			if !filepath.IsAbs(arg) {
				target = filepath.Join(effectiveCwd, arg)
			}
			if err := deps.Policy.CheckPath(target, false); err != nil {
				return out, err
			}
			data, readErr := os.ReadFile(target)
			if readErr != nil {
				out.ExitCode = 1
				out.Stderr += readErr.Error() + "\n"
				continue
			}
			b.Write(data)
		}
		out.DurationMs = time.Since(start).Milliseconds()
		out.Stdout, out.Truncated, out.FullOutputLog = truncateOutput(b.String(), maxBytes, "stdout")
		return out, nil
	}

	// External allowlisted commands execute directly (NO shell wrapper).
	switch head {
	case "git":
		for _, arg := range tokens[1:] {
			flag := arg
			if idx := strings.IndexByte(arg, '='); idx >= 0 {
				flag = arg[:idx]
			}
			if _, bad := dangerousGitFlags[flag]; bad {
				return out, fmt.Errorf("%w: git flag %q blocked in strict allowlist mode", policy.ErrCmdDenied, flag)
			}
		}
	case "go", "node", "python", "python3", "npm":
		// Exact token match only for version/info rules so e.g. "node --version -e ..." cannot run code.
		if len(tokens) != len(rule) {
			return out, fmt.Errorf("%w: extra arguments blocked for %q in strict allowlist mode", policy.ErrCmdDenied, strings.Join(rule, " "))
		}
	}

	binPath, lookErr := exec.LookPath(tokens[0])
	if lookErr != nil {
		return out, fmt.Errorf("allowlisted command %q not found: %w", tokens[0], lookErr)
	}

	timeoutSec := in.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = deps.Policy.Config().DefaultShellTimeoutSec
	}
	if timeoutSec > 60 {
		timeoutSec = 60
	}
	execCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()

	cmd := exec.CommandContext(execCtx, binPath, tokens[1:]...)
	cmd.Dir = effectiveCwd

	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	cmd.Stderr = &stderrBuf

	runErr := cmd.Run()
	out.DurationMs = time.Since(start).Milliseconds()
	if errors.Is(execCtx.Err(), context.DeadlineExceeded) {
		out.TimedOut = true
		out.ExitCode = -1
	} else if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			out.ExitCode = exitErr.ExitCode()
		} else {
			return out, fmt.Errorf("failed to execute %q: %w", binPath, runErr)
		}
	}

	stdoutStr, trunc1, log1 := truncateOutput(stdoutBuf.String(), maxBytes, "stdout")
	stderrStr, trunc2, log2 := truncateOutput(stderrBuf.String(), maxBytes/2, "stderr")
	out.Stdout = stdoutStr
	out.Stderr = stderrStr
	out.Truncated = trunc1 || trunc2
	if log1 != "" {
		out.FullOutputLog = log1
	} else if log2 != "" {
		out.FullOutputLog = log2
	}
	return out, nil
}

// lookPwsh caches the PowerShell 7 lookup so repeat shell_exec calls avoid repeated PATH scans.
var lookPwsh = sync.OnceValue(func() string {
	p, err := exec.LookPath("pwsh")
	if err != nil {
		return ""
	}
	return p
})

func resolveShell(requested, command string) (string, []string) {
	req := strings.ToLower(strings.TrimSpace(requested))
	if runtime.GOOS == "windows" {
		switch req {
		case "cmd", "cmd.exe":
			return "cmd.exe", []string{"/C", command}
		case "pwsh":
			if p := lookPwsh(); p != "" {
				return p, []string{"-NoProfile", "-NonInteractive", "-Command", command}
			}
			return "powershell.exe", []string{"-NoProfile", "-NonInteractive", "-Command", command}
		default:
			if p := lookPwsh(); p != "" && req == "" {
				return p, []string{"-NoProfile", "-NonInteractive", "-Command", command}
			}
			return "powershell.exe", []string{"-NoProfile", "-NonInteractive", "-Command", command}
		}
	}
	switch req {
	case "bash":
		return "bash", []string{"-c", command}
	case "zsh":
		return "zsh", []string{"-c", command}
	default:
		return "sh", []string{"-c", command}
	}
}

func truncateOutput(s string, maxBytes int, label string) (trimmed string, truncated bool, spillPath string) {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s, false, ""
	}
	tmpPath := filepath.Join(os.TempDir(), fmt.Sprintf("gemini-pc-mcp-%s-%d.log", label, time.Now().UnixNano()))
	if err := os.WriteFile(tmpPath, []byte(s), 0o600); err == nil {
		spillPath = tmpPath
	}
	headLen := maxBytes * 2 / 3
	tailLen := maxBytes / 3
	msg := fmt.Sprintf("\n\n... [truncated %d bytes; full output saved to %s] ...\n\n", len(s)-maxBytes, spillPath)
	return s[:headLen] + msg + s[len(s)-tailLen:], true, spillPath
}

type processListInput struct {
	Filter string `json:"filter,omitempty" jsonschema:"Optional case-insensitive substring filter on process name"`
	Limit  int    `json:"limit,omitempty" jsonschema:"Maximum number of processes to return (default 50, max 200)"`
}

type processListOutput struct {
	Total     int                    `json:"total"`
	Processes []platform.ProcessInfo `json:"processes"`
}

func registerProcessList(srv *mcp.Server, deps tools.Dependencies) {
	tools.Register(srv, deps, &mcp.Tool{
		Name:        "process_list",
		Title:       "List Running Processes",
		Description: "List running processes on the host computer sorted by memory usage, optionally filtered by name.",
		Annotations: &mcp.ToolAnnotations{
			Title:         "List Running Processes",
			ReadOnlyHint:  true,
			OpenWorldHint: tools.BoolPtr(false),
		},
	}, func(ctx context.Context, in processListInput) (processListOutput, error) {
		procs, err := deps.Platform.ListProcesses(ctx, in.Filter)
		if err != nil {
			return processListOutput{}, err
		}
		limit := in.Limit
		if limit <= 0 {
			limit = 50
		}
		if limit > 200 {
			limit = 200
		}
		total := len(procs)
		if len(procs) > limit {
			procs = procs[:limit]
		}
		return processListOutput{Total: total, Processes: procs}, nil
	})
}

type processKillInput struct {
	PID   uint32 `json:"pid" jsonschema:"Process ID (PID) to terminate"`
	Force bool   `json:"force,omitempty" jsonschema:"Force terminate the process"`
}

type processKillOutput struct {
	KilledPID uint32 `json:"killed_pid"`
	Status    string `json:"status"`
}

func registerProcessKill(srv *mcp.Server, deps tools.Dependencies) {
	tools.Register(srv, deps, &mcp.Tool{
		Name:        "process_kill",
		Title:       "Kill Process",
		Description: "Terminate a running process by PID.",
		Annotations: &mcp.ToolAnnotations{
			Title:           "Kill Process",
			ReadOnlyHint:    false,
			DestructiveHint: tools.BoolPtr(true),
			OpenWorldHint:   tools.BoolPtr(false),
		},
	}, func(ctx context.Context, in processKillInput) (processKillOutput, error) {
		if in.PID == 0 {
			return processKillOutput{}, errors.New("pid must be > 0")
		}
		if err := deps.Platform.KillProcess(ctx, in.PID, in.Force); err != nil {
			return processKillOutput{}, err
		}
		return processKillOutput{KilledPID: in.PID, Status: "terminated"}, nil
	})
}
