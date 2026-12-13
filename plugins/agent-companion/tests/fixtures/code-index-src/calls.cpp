void run() {
  plain(1);
  obj.field(2);
  ptr->arrow(3);
  Ns::qualified(4);
  A::B::nested(5);
  A::B::C::D::deepest(6);
  make<int>(7);
  obj.tmpl<int>(8);
  Ns::qtmpl<int>(9);
  A::B::nested_tmpl<int>(10);
  ptr->arrow_tmpl<int>(11);
  Box<int>::from(12);
  ::global(13);
  std::vector<int>::size_type size = 0;
  auto a = static_cast<int>(x);
  auto b = reinterpret_cast<char*>(p);
  auto c = dynamic_cast<D*>(p);
  auto d = const_cast<E*>(p);
  obj.template dep<int>(14);
  std::function<void()> f;
  void declared(int y);
  Foo::Bar x(1);
}
