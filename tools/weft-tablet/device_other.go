//go:build !linux || (!arm && !arm64)

package main

import "errors"

func runDevice(string, []string) error {
	return errors.New("this command runs on the reMarkable's Linux ARM build")
}
