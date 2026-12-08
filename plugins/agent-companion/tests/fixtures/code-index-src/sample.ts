import { helper } from './helper';

export interface Shape {
  area(): number;
}

export type Id = string | number;

export enum Color { Red, Green }

export class Square implements Shape {
  constructor(private side: number) {}
  area(): number {
    return helper(this.side);
  }
}

export function makeSquare(side: number): Square {
  return new Square(side);
}
