//go:build windows

package shell

import (
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modShell32          = windows.NewLazySystemDLL("shell32.dll")
	procSHQueryRecycle  = modShell32.NewProc("SHQueryRecycleBinW")
)

type shQueryRBInfo struct {
	cbSize      uint32
	i64Size     int64
	i64NumItems int64
}

func queryRecycleBin() (bytes int64, items int64, err error) {
	var info shQueryRBInfo
	info.cbSize = uint32(unsafe.Sizeof(info))
	r1, _, callErr := procSHQueryRecycle.Call(0, uintptr(unsafe.Pointer(&info)))
	if r1 != 0 {
		return 0, 0, callErr
	}
	return info.i64Size, info.i64NumItems, nil
}

func queryDriveSpace(root string) (freeBytes int64, totalBytes int64, err error) {
	p, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return 0, 0, err
	}
	var freeAvail, total, totalFree uint64
	if err := windows.GetDiskFreeSpaceEx(p, &freeAvail, &total, &totalFree); err != nil {
		return 0, 0, err
	}
	return int64(freeAvail), int64(total), nil
}

func isReparsePoint(path string) bool {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return false
	}
	attrs, err := syscall.GetFileAttributes(p)
	if err != nil {
		return false
	}
	return attrs&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0
}
