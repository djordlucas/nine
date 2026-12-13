//go:build wasip2 || tinygo

package main

//export run
func run() { main() }
