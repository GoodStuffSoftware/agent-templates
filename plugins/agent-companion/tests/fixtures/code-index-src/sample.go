package demo

import (
	"fmt"
	"strings"
)

type Point struct {
	X, Y int
}

func (p Point) Sum() int {
	return add(p.X, p.Y)
}

func add(a, b int) int {
	fmt.Println(strings.ToUpper("x"))
	return a + b
}
