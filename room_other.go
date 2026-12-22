//go:build !unix

package files

// noRoom reports whether err means the disk is full: unknown here.
func noRoom(error) bool { return false }
