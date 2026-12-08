use std::collections::HashMap;

pub struct Store {
    items: HashMap<String, i32>,
}

impl Store {
    pub fn get(&self, key: &str) -> i32 {
        lookup(&self.items, key)
    }
}

pub trait Named {
    fn name(&self) -> String;
}

fn lookup(map: &HashMap<String, i32>, key: &str) -> i32 {
    *map.get(key).unwrap_or(&0)
}
