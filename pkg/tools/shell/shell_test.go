package shell

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Waddah0-0/gemini-pc-mcp/internal/config"
	"github.com/Waddah0-0/gemini-pc-mcp/internal/policy"
	"github.com/Waddah0-0/gemini-pc-mcp/pkg/tools"
)

func newStrictTestDeps(t *testing.T) (tools.Dependencies, string, string) {
	t.Helper()
	root := t.TempDir()
	allowed := filepath.Join(root, "MoonWork")
	denied := filepath.Join(root, "secret")
	if err := os.MkdirAll(allowed, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(denied, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(allowed, "hello.txt"), []byte("moon-ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(denied, "key.pem"), []byte("TOP-SECRET"), 0o600); err != nil {
		t.Fatal(err)
	}

	eng, err := policy.New(config.PolicyConfig{
		Profile:                     config.ProfileBalanced,
		RateLimitPerMin:             60,
		DefaultShellTimeoutSec:      10,
		MaxOutputBytes:              8192,
		AllowedPaths:                []string{allowed},
		DeniedPaths:                 []string{denied},
		ShellRestrictToAllowedPaths: true,
		ShellAllowlist: []string{
			"pwd",
			"ls",
			"dir",
			"cat",
			"type",
			"echo",
			"date",
			"git status",
			"git --version",
			"go version",
			"node --version",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return tools.Dependencies{Policy: eng}, allowed, denied
}

func TestStrictShellAllowsSafeBuiltinsInsideMoonWork(t *testing.T) {
	deps, allowed, _ := newStrictTestDeps(t)
	ctx := context.Background()

	// pwd defaults to allowed_paths[0] when cwd omitted
	cwd, err := deps.Policy.CheckShellCwd("")
	if err != nil {
		t.Fatalf("CheckShellCwd failed: %v", err)
	}
	out, err := runStrictAllowlisted(ctx, deps, shellExecInput{Command: "pwd"}, cwd, 8192)
	if err != nil {
		t.Fatalf("pwd failed: %v", err)
	}
	if !strings.EqualFold(strings.TrimSpace(out.Stdout), allowed) {
		t.Fatalf("expected pwd=%q, got %q", allowed, out.Stdout)
	}

	// ls works inside MoonWork
	out, err = runStrictAllowlisted(ctx, deps, shellExecInput{Command: "ls"}, cwd, 8192)
	if err != nil || !strings.Contains(out.Stdout, "hello.txt") {
		t.Fatalf("ls failed: err=%v out=%q", err, out.Stdout)
	}

	// cat reads file inside MoonWork
	out, err = runStrictAllowlisted(ctx, deps, shellExecInput{Command: "cat hello.txt"}, cwd, 8192)
	if err != nil || strings.TrimSpace(out.Stdout) != "moon-ok" {
		t.Fatalf("cat failed: err=%v out=%q", err, out.Stdout)
	}
}

func TestStrictShellBlocksInjectionEscapeAndDisallowedCommands(t *testing.T) {
	deps, allowed, denied := newStrictTestDeps(t)
	ctx := context.Background()

	if _, err := deps.Policy.CheckShellCwd(denied); !errors.Is(err, policy.ErrPathDenied) {
		t.Fatalf("expected denied cwd blocked, got %v", err)
	}
	outside := filepath.Dir(allowed)
	if _, err := deps.Policy.CheckShellCwd(outside); !errors.Is(err, policy.ErrPathDenied) {
		t.Fatalf("expected outside cwd blocked, got %v", err)
	}

	blockedCmds := []string{
		"powershell -c whoami",
		"cmd /c dir",
		"echo hi; whoami",
		"ls | whoami",
		"ls && whoami",
		"echo $(whoami)",
		"echo `whoami`",
		"echo hi > out.txt",
		"cat ../secret/key.pem",
		"cat " + filepath.Join(denied, "key.pem"),
		"ls ..",
		"shutdown /s",
		"format c:",
		"del /s foo",
		"Remove-Item -Recurse C:\\foo",
		"reg delete HKLM\\Software\\x",
		"net user",
		"git -c core.pager=whoami status",
		"git --exec-path=C:\\ status",
		"node --version -e process.exit(1)",
	}
	for _, cmd := range blockedCmds {
		if _, err := runStrictAllowlisted(ctx, deps, shellExecInput{Command: cmd}, allowed, 8192); err == nil {
			t.Fatalf("expected command %q to be blocked, but it succeeded", cmd)
		}
	}

	// Shell & Env overrides blocked
	if _, err := runStrictAllowlisted(ctx, deps, shellExecInput{Command: "pwd", Shell: "powershell"}, allowed, 8192); err == nil {
		t.Fatalf("expected shell override blocked")
	}
	if _, err := runStrictAllowlisted(ctx, deps, shellExecInput{Command: "pwd", Env: map[string]string{"PATH": "C:\\evil"}}, allowed, 8192); err == nil {
		t.Fatalf("expected env override blocked")
	}
}

func TestDiskScanBuiltinsMetadataOnlyAndDeniedPathsSkipped(t *testing.T) {
	root := t.TempDir()
	downloads := filepath.Join(root, "Downloads")
	secretDir := filepath.Join(downloads, "secret_vault")
	subBig := filepath.Join(downloads, "bigdir")
	if err := os.MkdirAll(secretDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(subBig, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subBig, "large.bin"), make([]byte, 4096), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(secretDir, "vault.kdbx"), make([]byte, 16384), 0o600); err != nil {
		t.Fatal(err)
	}

	eng, err := policy.New(config.PolicyConfig{
		Profile:                     config.ProfileBalanced,
		RateLimitPerMin:             60,
		DefaultShellTimeoutSec:      10,
		MaxOutputBytes:              8192,
		AllowedPaths:                []string{root},
		DeniedPaths:                 []string{secretDir},
		ShellRestrictToAllowedPaths: true,
		ShellAllowlist:              []string{"du", "topfiles", "recyclebin"},
	})
	if err != nil {
		t.Fatal(err)
	}
	deps := tools.Dependencies{Policy: eng}
	targets := []diskTarget{{Key: "downloads", Path: downloads}}

	// du reports bigdir and skips secret_vault
	duOut, err := runDiskBuiltin(context.Background(), deps, "du", []string{"du", "downloads", "30"}, root, 8192, targets)
	if err != nil {
		t.Fatalf("du failed: %v", err)
	}
	if !strings.Contains(duOut.Stdout, "bigdir") {
		t.Fatalf("expected bigdir in du output: %s", duOut.Stdout)
	}
	if strings.Contains(duOut.Stdout, "secret_vault") || strings.Contains(duOut.Stdout, "vault.kdbx") {
		t.Fatalf("denied folder leaked into du output: %s", duOut.Stdout)
	}
	if !strings.Contains(duOut.Stdout, "skipped_denied=1") {
		t.Fatalf("expected skipped_denied=1 in du output: %s", duOut.Stdout)
	}

	// topfiles reports large.bin and never leaks vault.kdbx
	tfOut, err := runDiskBuiltin(context.Background(), deps, "topfiles", []string{"topfiles", "downloads", "30"}, root, 8192, targets)
	if err != nil {
		t.Fatalf("topfiles failed: %v", err)
	}
	if !strings.Contains(tfOut.Stdout, "large.bin") {
		t.Fatalf("expected large.bin in topfiles output: %s", tfOut.Stdout)
	}
	if strings.Contains(tfOut.Stdout, "vault.kdbx") {
		t.Fatalf("denied file leaked into topfiles output: %s", tfOut.Stdout)
	}

	// Reject raw arbitrary path arguments
	if _, err := runDiskBuiltin(context.Background(), deps, "du", []string{"du", secretDir}, root, 8192, targets); err == nil {
		t.Fatalf("expected raw path rejected in du")
	}
	if _, err := runDiskBuiltin(context.Background(), deps, "topfiles", []string{"topfiles", ".."}, root, 8192, targets); err == nil {
		t.Fatalf("expected traversal alias rejected in topfiles")
	}
}
