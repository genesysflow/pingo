// W0 spike: a 500-card board on live queries with optimistic moves. Not part of the app.
import { mount } from 'svelte';
import Board from './Board.svelte';

const params = new URLSearchParams(location.search);
mount(Board, {
  target: document.getElementById('board')!,
  props: {
    server: params.get('server') ?? location.origin,
    token: params.get('token') ?? '',
    space: params.get('space') ?? '',
    mode: params.get('mode') === 'board' ? 'board' : 'columns',
  },
});
