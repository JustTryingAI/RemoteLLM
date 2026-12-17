import type { en } from '../en';
import type { Dict } from '../types';
import core from './core';
import chat from './chat';
import feed from './feed';
import list from './list';
import model from './model';

export const ru: Dict<typeof en> = { ...core, ...chat, ...feed, ...list, ...model };
