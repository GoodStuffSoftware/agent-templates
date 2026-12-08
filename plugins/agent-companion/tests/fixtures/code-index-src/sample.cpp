#include <vector>
#include "widget.h"

namespace shapes {

class Circle {
 public:
  double area() const;
};

double Circle::area() const {
  return scale(3.14);
}

}  // namespace shapes

int scale(double v) {
  return static_cast<int>(v * 2);
}
