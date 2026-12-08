import os
from collections import OrderedDict


class Greeter:
    def greet(self, name):
        return format_name(name)


def format_name(name):
    return os.path.basename(name).title()


def main():
    g = Greeter()
    print(g.greet("x"))
