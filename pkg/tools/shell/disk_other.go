//go:build !windows

package shell

import "errors"

func queryRecycleBin() (int64, int64, error) {
	return 0, 0, errors.New("recyclebin query is only supported on Windows")
}

func queryDriveSpace(string) (int64, int64, error) {
	return 0, 0, errors.New("drive space query is only supported on non-Windows via statfs")
}

func isReparsePoint(string) bool {
	return false
}
