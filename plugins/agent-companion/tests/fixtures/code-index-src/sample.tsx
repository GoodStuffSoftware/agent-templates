import React from 'react';

export function Badge(props: { label: string }) {
  return <span>{props.label}</span>;
}

export class Panel extends React.Component {
  render() {
    return <Badge label="panel" />;
  }
}
