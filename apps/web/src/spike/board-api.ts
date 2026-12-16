import { makeFunctionReference } from '@rxferrix/client';

export interface Card {
  _id: string;
  status: number;
  rank: string;
  title: string;
  assignee?: string;
  priority: number;
}
export interface Column {
  status: number;
  cards: Card[];
  count: number;
}
export const COLUMNS = 5;
export const NAMES = ['Backlog', 'Todo', 'Doing', 'Review', 'Done'];
export const boardApi = {
  board: makeFunctionReference<'query', { space: string }, Column[]>('query', 'spike_board:board'),
  column: makeFunctionReference<'query', { space: string; status: number }, Column>(
    'query',
    'spike_board:column',
  ),
  move: makeFunctionReference<
    'mutation',
    { task: string; status: number; before?: string; after?: string },
    string
  >('mutation', 'spike_board:move_task'),
};
