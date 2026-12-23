package shell

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/Waddah0-0/gemini-pc-mcp/internal/policy"
	"github.com/Waddah0-0/gemini-pc-mcp/pkg/tools"
)

const (
	defaultTopN  = 30
	maxTopN      = 50
	maxScanNodes = 250_000
	maxScanTime  = 15 * time.Second
)

type diskTarget struct {
	Key  string
	Path string
}

type dirStat struct {
	Path  string
	Bytes int64
}

type fileStat struct {
	Path    string
	Bytes   int64
	ModTime time.Time
}

type scanResult struct {
	TotalBytes   int64
	FileCount    int64
	DirCount     int64
	SkippedDen   int64
	SkippedErr   int64
	SkippedLink  int64
	Truncated    bool
	TopDirs      []dirStat
	TopFiles     []fileStat
}

// approvedDiskTargets returns the fixed read-only metadata inspection roots.
// Callers select by alias only; arbitrary filesystem paths are rejected.
func approvedDiskTargets(moonWork string) []diskTarget {
	home, _ := os.UserHomeDir()
	localAppData := os.Getenv("LOCALAPPDATA")
	out := []diskTarget{}
	if home != "" {
		out = append(out,
			diskTarget{Key: "downloads", Path: filepath.Join(home, "Downloads")},
			diskTarget{Key: "documents", Path: filepath.Join(home, "Documents")},
			diskTarget{Key: "desktop", Path: filepath.Join(home, "Desktop")},
		)
	}
	if localAppData != "" {
		out = append(out, diskTarget{Key: "temp", Path: filepath.Join(localAppData, "Temp")})
	} else if t := os.TempDir(); t != "" {
		out = append(out, diskTarget{Key: "temp", Path: t})
	}
	if moonWork != "" {
		out = append(out, diskTarget{Key: "moonwork", Path: moonWork})
	}
	return out
}

func optionalDiskTargets() []diskTarget {
	out := []diskTarget{}
	if localAppData := os.Getenv("LOCALAPPDATA"); localAppData != "" {
		out = append(out, diskTarget{Key: "appdata", Path: localAppData})
	}
	out = append(out, diskTarget{Key: "root", Path: `C:\`})
	return out
}

func resolveDiskTargets(tokens []string, moonWork string, override []diskTarget) (selected []diskTarget, topN int, err error) {
	topN = defaultTopN
	all := override
	if len(all) == 0 {
		all = approvedDiskTargets(moonWork)
	}
	byKey := make(map[string]diskTarget, len(all)+2)
	for _, t := range all {
		byKey[t.Key] = t
	}
	if len(override) == 0 {
		for _, t := range optionalDiskTargets() {
			byKey[t.Key] = t
		}
	}

	reqKey := "all"
	for _, raw := range tokens[1:] {
		arg := strings.ToLower(strings.TrimSpace(raw))
		if arg == "" {
			continue
		}
		if n, parseErr := strconv.Atoi(arg); parseErr == nil {
			if n < 1 {
				n = 1
			}
			if n > maxTopN {
				n = maxTopN
			}
			topN = n
			continue
		}
		if reqKey != "all" {
			return nil, 0, fmt.Errorf("%w: specify at most one target alias", policy.ErrCmdDenied)
		}
		reqKey = arg
	}

	if reqKey == "all" {
		return all, topN, nil
	}
	hit, ok := byKey[reqKey]
	if !ok {
		keys := make([]string, 0, len(byKey)+1)
		keys = append(keys, "all")
		for k := range byKey {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		return nil, 0, fmt.Errorf("%w: unknown disk target %q (allowed: %s)", policy.ErrCmdDenied, reqKey, strings.Join(keys, ", "))
	}
	return []diskTarget{hit}, topN, nil
}

// scanMetadataOnly walks roots using directory entry metadata only (Size/ModTime).
// It never opens or reads file contents, never follows symlinks/reparse points,
// and skips any path matched by policy.IsPathDenied (root) / IsPathDeniedFast (descendants).
func scanMetadataOnly(scanCtx context.Context, eng *policy.Engine, roots []diskTarget, topN int) scanResult {
	var res scanResult
	dirTotals := make(map[string]int64)
	files := make([]fileStat, 0, 1024)
	nodes := 0

	for _, root := range roots {
		if scanCtx.Err() != nil {
			res.Truncated = true
			break
		}
		if root.Path == "" {
			continue
		}
		if eng.IsPathDenied(root.Path) {
			res.SkippedDen++
			continue
		}
		info, err := os.Lstat(root.Path)
		if err != nil {
			res.SkippedErr++
			continue
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || isReparsePoint(root.Path) {
			res.SkippedLink++
			continue
		}
		// Resolve Windows 8.3 short names (e.g. RANABA~1) once per root so
		// zero-syscall IsPathDeniedFast matches normalized denied_paths exactly.
		rootClean := filepath.Clean(root.Path)
		if resolved, resErr := filepath.EvalSymlinks(rootClean); resErr == nil {
			rootClean = filepath.Clean(resolved)
		}

		_ = filepath.WalkDir(rootClean, func(p string, d fs.DirEntry, walkErr error) error {
			if scanCtx.Err() != nil {
				res.Truncated = true
				return fs.SkipAll
			}
			nodes++
			if nodes > maxScanNodes {
				res.Truncated = true
				return fs.SkipAll
			}
			if walkErr != nil {
				res.SkippedErr++
				if d != nil && d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			isDir := d.IsDir()
			if d.Type()&os.ModeSymlink != 0 || (isDir && isReparsePoint(p)) {
				res.SkippedLink++
				if isDir {
					return filepath.SkipDir
				}
				return nil
			}
			if isDir {
				if eng.IsPathDeniedFast(p) {
					res.SkippedDen++
					return filepath.SkipDir
				}
				res.DirCount++
				return nil
			}
			if eng.IsPathDeniedFast(p) {
				res.SkippedDen++
				return nil
			}
			fi, infoErr := d.Info()
			if infoErr != nil {
				res.SkippedErr++
				return nil
			}
			sz := fi.Size()
			res.FileCount++
			res.TotalBytes += sz

			// Accumulate size into every ancestor directory up to rootClean.
			cur := filepath.Dir(p)
			for {
				dirTotals[cur] += sz
				if strings.EqualFold(cur, rootClean) {
					break
				}
				parent := filepath.Dir(cur)
				if parent == cur {
					break
				}
				cur = parent
			}

			// Track candidate top files (compact periodically so memory stays bounded).
			if len(files) < topN*8 || sz > files[len(files)-1].Bytes {
				files = append(files, fileStat{Path: p, Bytes: sz, ModTime: fi.ModTime()})
				if len(files) > topN*16 {
					sort.Slice(files, func(i, j int) bool { return files[i].Bytes > files[j].Bytes })
					files = files[:topN*2]
				}
			}
			return nil
		})
	}

	sort.Slice(files, func(i, j int) bool { return files[i].Bytes > files[j].Bytes })
	if len(files) > topN {
		files = files[:topN]
	}
	res.TopFiles = files

	dirs := make([]dirStat, 0, len(dirTotals))
	for p, b := range dirTotals {
		dirs = append(dirs, dirStat{Path: p, Bytes: b})
	}
	sort.Slice(dirs, func(i, j int) bool { return dirs[i].Bytes > dirs[j].Bytes })
	if len(dirs) > topN {
		dirs = dirs[:topN]
	}
	res.TopDirs = dirs
	return res
}

func formatBytes(b int64) string {
	const unit = 1024.0
	if b < 1024 {
		return fmt.Sprintf("%d B", b)
	}
	val := float64(b)
	for _, suf := range []string{"KB", "MB", "GB", "TB"} {
		val /= unit
		if val < unit || suf == "TB" {
			return fmt.Sprintf("%.2f %s", val, suf)
		}
	}
	return fmt.Sprintf("%d B", b)
}

func runDiskBuiltin(ctx context.Context, deps tools.Dependencies, head string, tokens []string, moonWork string, maxBytes int, overrideTargets []diskTarget) (shellExecOutput, error) {
	var out shellExecOutput
	start := time.Now()

	if head == "recyclebin" {
		if len(tokens) != 1 {
			return out, fmt.Errorf("%w: recyclebin takes no arguments", policy.ErrCmdDenied)
		}
		rbBytes, rbItems, rbErr := queryRecycleBin()
		out.DurationMs = time.Since(start).Milliseconds()
		if rbErr != nil {
			out.ExitCode = 1
			out.Stderr = rbErr.Error() + "\n"
			return out, nil
		}
		out.Stdout = fmt.Sprintf("Recycle Bin (read-only): %s (%d bytes), %d items\n", formatBytes(rbBytes), rbBytes, rbItems)
		return out, nil
	}

	targets, topN, err := resolveDiskTargets(tokens, moonWork, overrideTargets)
	if err != nil {
		return out, err
	}

	scanCtx, cancel := context.WithTimeout(ctx, maxScanTime)
	defer cancel()

	var b strings.Builder
	// Instant 1-level metadata view for "du root" (never recurses into Windows / Program Files).
	if len(targets) == 1 && targets[0].Key == "root" {
		if free, total, drvErr := queryDriveSpace(`C:\`); drvErr == nil && total > 0 {
			used := total - free
			pct := float64(used) * 100 / float64(total)
			fmt.Fprintf(&b, "Drive C:\\  Total: %s | Used: %s (%.1f%%) | Free: %s\n", formatBytes(total), formatBytes(used), pct, formatBytes(free))
		}
		entries, readErr := os.ReadDir(`C:\`)
		if readErr != nil {
			out.ExitCode = 1
			out.Stderr = readErr.Error() + "\n"
			return out, nil
		}
		var topFiles []fileStat
		var topDirs []string
		for _, e := range entries {
			full := filepath.Join(`C:\`, e.Name())
			if deps.Policy.IsPathDeniedFast(full) {
				continue
			}
			if e.IsDir() {
				topDirs = append(topDirs, full)
			} else if fi, infoErr := e.Info(); infoErr == nil {
				topFiles = append(topFiles, fileStat{Path: full, Bytes: fi.Size(), ModTime: fi.ModTime()})
			}
		}
		sort.Slice(topFiles, func(i, j int) bool { return topFiles[i].Bytes > topFiles[j].Bytes })
		if len(topFiles) > topN {
			topFiles = topFiles[:topN]
		}
		b.WriteString("\nTop-level files on C:\\ (1-level metadata only):\n")
		for i, f := range topFiles {
			fmt.Fprintf(&b, "%2d. %10s  %s  %s\n", i+1, formatBytes(f.Bytes), f.ModTime.Format("2006-01-02"), f.Path)
		}
		sort.Strings(topDirs)
		b.WriteString("\nTop-level directories on C:\\:\n")
		for _, d := range topDirs {
			fmt.Fprintf(&b, "- %s\n", d)
		}
		out.DurationMs = time.Since(start).Milliseconds()
		out.Stdout, out.Truncated, out.FullOutputLog = truncateOutput(b.String(), maxBytes, "stdout")
		return out, nil
	}

	if head == "du" {
		if free, total, drvErr := queryDriveSpace(`C:\`); drvErr == nil && total > 0 {
			used := total - free
			pct := float64(used) * 100 / float64(total)
			fmt.Fprintf(&b, "Drive C:\\  Total: %s | Used: %s (%.1f%%) | Free: %s\n", formatBytes(total), formatBytes(used), pct, formatBytes(free))
		}
		if rbBytes, rbItems, rbErr := queryRecycleBin(); rbErr == nil {
			fmt.Fprintf(&b, "Recycle Bin: %s (%d items)\n", formatBytes(rbBytes), rbItems)
		}
		b.WriteString("\nPer-target summary (metadata-only, denied_paths & symlinks skipped):\n")
		var allDirs []dirStat
		for _, t := range targets {
			sub := scanMetadataOnly(scanCtx, deps.Policy, []diskTarget{t}, topN)
			allDirs = append(allDirs, sub.TopDirs...)
			fmt.Fprintf(&b, "- %-10s %10s  files=%-7d dirs=%-6d skipped_denied=%d skipped_err=%d skipped_link=%d%s  (%s)\n",
				t.Key, formatBytes(sub.TotalBytes), sub.FileCount, sub.DirCount, sub.SkippedDen, sub.SkippedErr, sub.SkippedLink,
				func() string {
					if sub.Truncated {
						return " [TRUNCATED]"
					}
					return ""
				}(), t.Path)
		}

		sort.Slice(allDirs, func(i, j int) bool { return allDirs[i].Bytes > allDirs[j].Bytes })
		if len(allDirs) > topN {
			allDirs = allDirs[:topN]
		}
		fmt.Fprintf(&b, "\nTop %d largest folders:\n", len(allDirs))
		for i, d := range allDirs {
			fmt.Fprintf(&b, "%2d. %10s  %s\n", i+1, formatBytes(d.Bytes), d.Path)
		}
	} else {
		// topfiles
		combined := scanMetadataOnly(scanCtx, deps.Policy, targets, topN)
		fmt.Fprintf(&b, "Top %d largest files (total scanned: %s across %d files; skipped_denied=%d skipped_err=%d skipped_link=%d%s):\n",
			len(combined.TopFiles), formatBytes(combined.TotalBytes), combined.FileCount, combined.SkippedDen, combined.SkippedErr, combined.SkippedLink,
			func() string {
				if combined.Truncated {
					return " [TRUNCATED]"
				}
				return ""
			}())
		for i, f := range combined.TopFiles {
			fmt.Fprintf(&b, "%2d. %10s  %s  %s\n", i+1, formatBytes(f.Bytes), f.ModTime.Format("2006-01-02"), f.Path)
		}
	}

	out.DurationMs = time.Since(start).Milliseconds()
	out.Stdout, out.Truncated, out.FullOutputLog = truncateOutput(b.String(), maxBytes, "stdout")
	return out, nil
}
