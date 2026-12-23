package policy

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Waddah0-0/gemini-pc-mcp/internal/config"
)

var (
	ErrPaused      = errors.New("remote access is currently paused by the host kill-switch")
	ErrRateLimited = errors.New("rate limit exceeded; slow down tool calls")
	ErrToolDenied  = errors.New("tool is disabled or not permitted under the active policy profile")
	ErrPathDenied  = errors.New("path is not permitted under the active policy")
	ErrCmdDenied   = errors.New("command blocked by balanced safety profile")
)

// AuditEvent captures a single tool invocation for structured logging and UI inspection.
type AuditEvent struct {
	Timestamp  time.Time `json:"ts"`
	ClientID   string    `json:"client_id,omitempty"`
	Transport  string    `json:"transport"`
	Tool       string    `json:"tool"`
	Args       string    `json:"args,omitempty"`
	DurationMs int64     `json:"duration_ms"`
	OK         bool      `json:"ok"`
	Error      string    `json:"error,omitempty"`
}

// Engine enforces kill-switch, permission profiles, rate limits, path rules, and audit logging.
type Engine struct {
	cfg           config.PolicyConfig
	paused        atomic.Bool
	disabledTools map[string]struct{}
	allowedPaths   []string
	deniedPaths    []string
	shellAllowlist [][]string
	balancedDeny   []*regexp.Regexp

	rateMu      sync.Mutex
	rateTokens  float64
	rateLastRef time.Time

	auditMu   sync.Mutex
	auditFile *os.File
	recent    []AuditEvent
	recentCap int
}

// New creates a new policy engine and opens the JSONL audit log (if configured).
func New(cfg config.PolicyConfig) (*Engine, error) {
	e := &Engine{
		cfg:           cfg,
		disabledTools: make(map[string]struct{}, len(cfg.DisabledTools)),
		recentCap:     200,
		rateTokens:    float64(cfg.RateLimitPerMin),
		rateLastRef:   time.Now(),
	}

	for _, t := range cfg.DisabledTools {
		e.disabledTools[strings.ToLower(strings.TrimSpace(t))] = struct{}{}
	}
	for _, p := range cfg.AllowedPaths {
		if abs, err := normalizePath(p); err == nil {
			e.allowedPaths = append(e.allowedPaths, abs)
		}
	}
	for _, p := range cfg.DeniedPaths {
		if abs, err := normalizePath(p); err == nil {
			e.deniedPaths = append(e.deniedPaths, abs)
		}
	}
	for _, entry := range cfg.ShellAllowlist {
		if toks, err := SplitShellTokens(entry); err == nil && len(toks) > 0 {
			toks[0] = normalizeExeToken(toks[0])
			for i := 1; i < len(toks); i++ {
				toks[i] = strings.ToLower(toks[i])
			}
			e.shellAllowlist = append(e.shellAllowlist, toks)
		}
	}

	if cfg.Profile == config.ProfileBalanced {
		e.balancedDeny = []*regexp.Regexp{
			regexp.MustCompile(`(?i)\bformat\s+[a-z]:`),
			regexp.MustCompile(`(?i)\bdiskpart\b`),
			regexp.MustCompile(`(?i)\bbcdedit\b`),
			regexp.MustCompile(`(?i)\breg\s+delete\s+hklm\\`),
			regexp.MustCompile(`(?i)\brm\s+-rf\s+/\s*$`),
			regexp.MustCompile(`(?i)\bremove-item\b.*\b-recurse\b.*\b(c:\\windows|c:\\program files)\b`),
		}
	}

	if cfg.AuditLogPath != "" {
		if err := os.MkdirAll(filepath.Dir(cfg.AuditLogPath), 0o700); err != nil {
			return nil, fmt.Errorf("create audit log dir: %w", err)
		}
		f, err := os.OpenFile(cfg.AuditLogPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return nil, fmt.Errorf("open audit log %q: %w", cfg.AuditLogPath, err)
		}
		e.auditFile = f
	}

	return e, nil
}

// Close flushes and closes the audit log file.
func (e *Engine) Close() error {
	e.auditMu.Lock()
	defer e.auditMu.Unlock()
	if e.auditFile != nil {
		err := e.auditFile.Close()
		e.auditFile = nil
		return err
	}
	return nil
}

// Profile returns the active permission profile name.
func (e *Engine) Profile() string {
	return e.cfg.Profile
}

// Config returns a copy of the policy configuration.
func (e *Engine) Config() config.PolicyConfig {
	return e.cfg
}

// Paused returns true if the kill-switch is engaged.
func (e *Engine) Paused() bool {
	return e.paused.Load()
}

// SetPaused toggles the global kill-switch.
func (e *Engine) SetPaused(p bool) {
	e.paused.Store(p)
}

// ToolAllowed reports whether a tool is statically permitted by the active profile and disabled list.
// Tools that fail this check are neither advertised in tools/list nor callable.
func (e *Engine) ToolAllowed(toolName string, readOnly bool) bool {
	if _, disabled := e.disabledTools[strings.ToLower(toolName)]; disabled {
		return false
	}
	if e.cfg.Profile == config.ProfileReadOnly && !readOnly {
		return false
	}
	return true
}

// CheckTool verifies kill-switch, profile permissions, disabled list, and rate limit.
func (e *Engine) CheckTool(toolName string, readOnly bool) error {
	if e.paused.Load() {
		return ErrPaused
	}
	if _, disabled := e.disabledTools[strings.ToLower(toolName)]; disabled {
		return fmt.Errorf("%w: %s", ErrToolDenied, toolName)
	}
	if e.cfg.Profile == config.ProfileReadOnly && !readOnly {
		return fmt.Errorf("%w: %s requires write/exec permissions (current profile: readonly)", ErrToolDenied, toolName)
	}
	if !e.allowRate() {
		return ErrRateLimited
	}
	return nil
}

// CheckPath validates filesystem access against allowed_paths / denied_paths and profile rules.
func (e *Engine) CheckPath(target string, write bool) error {
	if e.paused.Load() {
		return ErrPaused
	}
	if write && e.cfg.Profile == config.ProfileReadOnly {
		return fmt.Errorf("%w: write denied in readonly profile", ErrPathDenied)
	}
	norm, err := normalizePath(target)
	if err != nil {
		return fmt.Errorf("invalid path %q: %w", target, err)
	}
	for _, denied := range e.deniedPaths {
		if pathHasPrefix(norm, denied) {
			return fmt.Errorf("%w: %s is in denied_paths", ErrPathDenied, target)
		}
	}
	if len(e.allowedPaths) > 0 {
		ok := false
		for _, allowed := range e.allowedPaths {
			if pathHasPrefix(norm, allowed) {
				ok = true
				break
			}
		}
		if !ok {
			return fmt.Errorf("%w: %s is outside allowed_paths", ErrPathDenied, target)
		}
	}
	if write && e.cfg.Profile == config.ProfileBalanced {
		switch runtime.GOOS {
		case "windows":
			if winDir := os.Getenv("WINDIR"); winDir != "" {
				if normWin, err := normalizePath(winDir); err == nil && pathHasPrefix(norm, normWin) {
					return fmt.Errorf("%w: writes to %s blocked in balanced profile", ErrPathDenied, winDir)
				}
			}
		case "linux":
			for _, protected := range []string{"/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/root", "/sbin", "/sys", "/usr"} {
				if pathHasPrefix(norm, protected) {
					return fmt.Errorf("%w: writes to %s blocked in balanced profile", ErrPathDenied, protected)
				}
			}
		}
	}
	return nil
}

// ShellStrictMode reports whether shell_exec must run in strict allowlist / no-shell mode.
func (e *Engine) ShellStrictMode() bool {
	return e.cfg.ShellRestrictToAllowedPaths || len(e.cfg.ShellAllowlist) > 0
}

// CheckShellCwd returns the validated working directory for shell_exec.
// In strict mode, omitting cwd defaults to allowed_paths[0], and any path outside
// allowed_paths or inside denied_paths is rejected.
func (e *Engine) CheckShellCwd(cwd string) (string, error) {
	if e.paused.Load() {
		return "", ErrPaused
	}
	effective := strings.TrimSpace(cwd)
	if effective == "" {
		if e.cfg.ShellRestrictToAllowedPaths {
			if len(e.cfg.AllowedPaths) == 0 {
				return "", fmt.Errorf("%w: shell_restrict_to_allowed_paths requires allowed_paths", ErrPathDenied)
			}
			effective = e.cfg.AllowedPaths[0]
		} else {
			return "", nil
		}
	}
	if err := e.CheckPath(effective, false); err != nil {
		return "", err
	}
	return filepath.Clean(effective), nil
}

// IsPathDenied reports whether target falls inside any configured denied_paths entry.
// Used by read-only metadata scanners (du/topfiles) to skip sensitive directories
// without widening allowed_paths for fs_read/fs_write.
func (e *Engine) IsPathDenied(target string) bool {
	norm, err := normalizePath(target)
	if err != nil {
		return true
	}
	for _, denied := range e.deniedPaths {
		if pathHasPrefix(norm, denied) {
			return true
		}
	}
	return false
}

// IsPathDeniedFast performs a zero-syscall prefix check against normalized denied_paths.
// Callers must verify the root via IsPathDenied and skip symlinks/reparse points during traversal.
func (e *Engine) IsPathDeniedFast(target string) bool {
	if len(e.deniedPaths) == 0 {
		return false
	}
	clean := filepath.Clean(target)
	if runtime.GOOS == "windows" {
		clean = strings.ToLower(clean)
	}
	for _, denied := range e.deniedPaths {
		if pathHasPrefix(clean, denied) {
			return true
		}
	}
	return false
}

var blockedAppLaunchNames = map[string]struct{}{
	"powershell":      {},
	"powershell_ise":  {},
	"pwsh":            {},
	"cmd":             {},
	"conhost":         {},
	"wt":              {},
	"windowsterminal": {},
	"wscript":         {},
	"cscript":         {},
	"mshta":           {},
	"rundll32":        {},
	"regedit":         {},
	"reg":             {},
	"sc":              {},
	"net":             {},
	"netsh":           {},
	"certutil":        {},
	"bitsadmin":       {},
	"wsl":             {},
	"bash":            {},
	"sh":              {},
	"zsh":             {},
	"diskpart":        {},
	"bcdedit":         {},
	"shutdown":        {},
	"logoff":          {},
	"taskkill":        {},
	"msiexec":         {},
	"forfiles":        {},
	"pcalua":          {},
}

var blockedAppLaunchExts = map[string]struct{}{
	".ps1": {}, ".psm1": {}, ".psd1": {},
	".bat": {}, ".cmd": {}, ".vbs": {},
	".vbe": {}, ".js": {}, ".jse": {},
	".wsf": {}, ".wsh": {}, ".hta": {},
	".reg": {}, ".scr": {}, ".pif": {},
}

// CheckAppLaunch blocks shell/script/LOLBin executables and denied paths in strict mode
// so app_launch cannot bypass the shell_exec allowlist.
func (e *Engine) CheckAppLaunch(target, args, workingDir string) error {
	if e.paused.Load() {
		return ErrPaused
	}
	if !e.ShellStrictMode() {
		return nil
	}
	trimmed := strings.TrimSpace(strings.Trim(target, `"`))
	if trimmed == "" {
		return errors.New("target is required")
	}
	lower := strings.ToLower(trimmed)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		base := strings.ToLower(filepath.Base(trimmed))
		ext := filepath.Ext(base)
		if _, badExt := blockedAppLaunchExts[ext]; badExt {
			return fmt.Errorf("%w: launching script extension %q is blocked in strict mode", ErrCmdDenied, ext)
		}
		stem := strings.TrimSuffix(base, ext)
		if _, bad := blockedAppLaunchNames[stem]; bad {
			return fmt.Errorf("%w: launching %q is blocked in strict mode (prevents bypassing shell_exec allowlist)", ErrCmdDenied, base)
		}
		if strings.ContainsAny(trimmed, `/\:`) && e.IsPathDenied(trimmed) {
			return fmt.Errorf("%w: %s is in denied_paths", ErrPathDenied, target)
		}
	}
	if strings.TrimSpace(workingDir) != "" && e.IsPathDenied(workingDir) {
		return fmt.Errorf("%w: working_dir %s is in denied_paths", ErrPathDenied, workingDir)
	}
	return nil
}

// CheckShellArgPath blocks path-like arguments that escape allowed_paths or touch denied_paths.
func (e *Engine) CheckShellArgPath(cwd, arg string) error {
	if strings.Contains(arg, "~") || strings.Contains(arg, "%") || strings.HasPrefix(arg, `\\`) {
		return fmt.Errorf("%w: disallowed path token %q", ErrPathDenied, arg)
	}
	// Check value side of --flag=value arguments as well.
	checkVal := arg
	if strings.HasPrefix(arg, "-") {
		if idx := strings.IndexByte(arg, '='); idx >= 0 {
			checkVal = arg[idx+1:]
		} else {
			return nil
		}
	}
	if checkVal == "" {
		return nil
	}
	looksLikePath := checkVal == "." || checkVal == ".." ||
		strings.Contains(checkVal, "..") ||
		strings.ContainsAny(checkVal, `/\:`) ||
		strings.HasPrefix(checkVal, ".")
	if !looksLikePath {
		// Also verify relative file names when cwd is provided and target exists.
		if cwd != "" {
			candidate := filepath.Join(cwd, checkVal)
			if _, err := os.Lstat(candidate); err == nil {
				return e.CheckPath(candidate, false)
			}
		}
		return nil
	}
	target := checkVal
	if !filepath.IsAbs(checkVal) && cwd != "" {
		target = filepath.Join(cwd, checkVal)
	}
	return e.CheckPath(target, false)
}

// MatchShellAllowlist reports whether parsed command tokens match a configured allowlist prefix.
func (e *Engine) MatchShellAllowlist(tokens []string) ([]string, bool) {
	if len(tokens) == 0 || len(e.shellAllowlist) == 0 {
		return nil, false
	}
	head := normalizeExeToken(tokens[0])
	if strings.ContainsAny(head, `/\`) {
		return nil, false
	}
	for _, rule := range e.shellAllowlist {
		if len(tokens) < len(rule) {
			continue
		}
		if head != rule[0] {
			continue
		}
		ok := true
		for i := 1; i < len(rule); i++ {
			if strings.ToLower(tokens[i]) != rule[i] {
				ok = false
				break
			}
		}
		if ok {
			return rule, true
		}
	}
	return nil, false
}

// SplitShellTokens splits a command line into literal argv tokens while rejecting
// all shell metacharacters, expansion tokens, newlines, and unclosed quotes.
func SplitShellTokens(cmd string) ([]string, error) {
	if strings.TrimSpace(cmd) == "" {
		return nil, errors.New("command is required")
	}
	for _, r := range cmd {
		switch r {
		case ';', '|', '&', '<', '>', '`', '$', '\r', '\n', '\x00':
			return nil, fmt.Errorf("%w: forbidden shell metacharacter %q", ErrCmdDenied, r)
		}
	}
	var tokens []string
	var cur strings.Builder
	inQuote := rune(0)
	tokenStarted := false
	for _, r := range cmd {
		if inQuote != 0 {
			if r == inQuote {
				inQuote = 0
			} else {
				cur.WriteRune(r)
			}
			continue
		}
		switch r {
		case '"', '\'':
			inQuote = r
			tokenStarted = true
		case ' ', '\t':
			if tokenStarted {
				tokens = append(tokens, cur.String())
				cur.Reset()
				tokenStarted = false
			}
		default:
			cur.WriteRune(r)
			tokenStarted = true
		}
	}
	if inQuote != 0 {
		return nil, fmt.Errorf("%w: unclosed quote in command", ErrCmdDenied)
	}
	if tokenStarted {
		tokens = append(tokens, cur.String())
	}
	if len(tokens) == 0 {
		return nil, errors.New("command is required")
	}
	return tokens, nil
}

func normalizeExeToken(tok string) string {
	s := strings.ToLower(strings.TrimSpace(tok))
	s = strings.TrimSuffix(s, ".exe")
	s = strings.TrimSuffix(s, ".cmd")
	s = strings.TrimSuffix(s, ".bat")
	return s
}

// CheckCommand validates a shell command against profile safety rules.
func (e *Engine) CheckCommand(cmd string) error {
	if e.paused.Load() {
		return ErrPaused
	}
	if e.cfg.Profile == config.ProfileReadOnly {
		return fmt.Errorf("%w: shell execution disabled in readonly profile", ErrToolDenied)
	}
	if e.ShellStrictMode() {
		tokens, err := SplitShellTokens(cmd)
		if err != nil {
			return err
		}
		if _, ok := e.MatchShellAllowlist(tokens); !ok {
			return fmt.Errorf("%w: command not in policy.shell_allowlist (%s)", ErrCmdDenied, strings.Join(e.cfg.ShellAllowlist, ", "))
		}
		return nil
	}
	for _, rx := range e.balancedDeny {
		if rx.MatchString(cmd) {
			return fmt.Errorf("%w: matched safety rule %q", ErrCmdDenied, rx.String())
		}
	}
	return nil
}

func (e *Engine) allowRate() bool {
	if e.cfg.RateLimitPerMin <= 0 {
		return true
	}
	e.rateMu.Lock()
	defer e.rateMu.Unlock()

	now := time.Now()
	elapsed := now.Sub(e.rateLastRef).Seconds()
	e.rateLastRef = now

	ratePerSec := float64(e.cfg.RateLimitPerMin) / 60.0
	e.rateTokens += elapsed * ratePerSec
	maxTokens := float64(e.cfg.RateLimitPerMin)
	if e.rateTokens > maxTokens {
		e.rateTokens = maxTokens
	}
	if e.rateTokens < 1.0 {
		return false
	}
	e.rateTokens -= 1.0
	return true
}

// RecordAudit writes an AuditEvent to the JSONL audit log and the in-memory ring buffer.
func (e *Engine) RecordAudit(ev AuditEvent) {
	if ev.Timestamp.IsZero() {
		ev.Timestamp = time.Now().UTC()
	}
	if len(ev.Args) > 512 {
		ev.Args = ev.Args[:512] + "...(truncated)"
	}

	e.auditMu.Lock()
	defer e.auditMu.Unlock()

	if len(e.recent) >= e.recentCap {
		copy(e.recent, e.recent[1:])
		e.recent[len(e.recent)-1] = ev
	} else {
		e.recent = append(e.recent, ev)
	}

	if e.auditFile != nil {
		if b, err := json.Marshal(ev); err == nil {
			_, _ = e.auditFile.Write(append(b, '\n'))
		}
	}
}

// RecentAudit returns up to n most recent audit events (newest last).
func (e *Engine) RecentAudit(n int) []AuditEvent {
	e.auditMu.Lock()
	defer e.auditMu.Unlock()

	if n <= 0 || n > len(e.recent) {
		n = len(e.recent)
	}
	out := make([]AuditEvent, n)
	copy(out, e.recent[len(e.recent)-n:])
	return out
}

func normalizePath(p string) (string, error) {
	abs, err := filepath.Abs(filepath.Clean(p))
	if err != nil {
		return "", err
	}
	current := abs
	var missing []string
	for {
		resolved, resolveErr := filepath.EvalSymlinks(current)
		if resolveErr == nil {
			abs = resolved
			for i := len(missing) - 1; i >= 0; i-- {
				abs = filepath.Join(abs, missing[i])
			}
			break
		}
		if !errors.Is(resolveErr, os.ErrNotExist) {
			return "", fmt.Errorf("resolve path %q: %w", current, resolveErr)
		}
		if _, lstatErr := os.Lstat(current); lstatErr == nil {
			return "", fmt.Errorf("resolve existing path %q: %w", current, resolveErr)
		} else if !errors.Is(lstatErr, os.ErrNotExist) {
			return "", fmt.Errorf("inspect path %q: %w", current, lstatErr)
		}
		parent := filepath.Dir(current)
		if parent == current {
			return "", fmt.Errorf("resolve path %q: %w", abs, resolveErr)
		}
		missing = append(missing, filepath.Base(current))
		current = parent
	}
	if runtime.GOOS == "windows" {
		abs = strings.ToLower(abs)
	}
	return abs, nil
}

func pathHasPrefix(path, prefix string) bool {
	if path == prefix {
		return true
	}
	sep := string(filepath.Separator)
	if !strings.HasSuffix(prefix, sep) {
		prefix += sep
	}
	return strings.HasPrefix(path, prefix)
}
