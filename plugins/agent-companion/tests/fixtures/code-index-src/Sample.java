package demo;

import java.util.List;

public interface Named {
    String name();
}

public class Sample implements Named {
    public String name() {
        return helper("x");
    }

    private String helper(String s) {
        return s.trim();
    }
}
