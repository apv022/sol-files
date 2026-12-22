//go:build unix

package files

import (
	"errors"
	"syscall"
)

// noRoom reports whether err means the disk is full.
func noRoom(err error) bool {
	return errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT)
}
