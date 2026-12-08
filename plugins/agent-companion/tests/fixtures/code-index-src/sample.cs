using System;
using System.Collections.Generic;

namespace Demo.Shapes
{
    public interface IShape
    {
        double Area();
    }

    public class Rect : IShape
    {
        public double Area()
        {
            return Helper.Mul(2, 3);
        }
    }
}
