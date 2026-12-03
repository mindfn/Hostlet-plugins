import { newId, readJson, writeJson } from 'hostlet/sdk';

export interface Note {
  id: string;
  topicId: string;
  text: string;
  /** Member ID, or `owner` when written from the console. */
  by: string;
  at: number;
}

/**
 * Notes kept in one JSON file under the plugin's data directory.
 * The data directory survives reinstalls; the package directory (ext.dir) does not.
 */
export class NoteStore {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  private read(): Note[] {
    return readJson<Note[]>(this.file, []);
  }

  private write(notes: Note[]): void {
    writeJson(this.file, notes);
  }

  list(topicId: string, order: 'newest' | 'oldest'): Note[] {
    const notes = this.read().filter((note) => note.topicId === topicId);
    return order === 'newest' ? notes.reverse() : notes;
  }

  add(topicId: string, text: string, by: string, max: number): Note {
    const note: Note = { id: newId('note'), topicId, text, by, at: Date.now() };
    const all = [...this.read(), note];
    const mine = all.filter((one) => one.topicId === topicId);
    const drop = new Set(mine.slice(0, Math.max(0, mine.length - max)).map((one) => one.id));
    this.write(all.filter((one) => !drop.has(one.id)));
    return note;
  }

  remove(topicId: string, id: string): boolean {
    const all = this.read();
    const kept = all.filter((note) => !(note.topicId === topicId && note.id === id));
    if (kept.length === all.length) return false;
    this.write(kept);
    return true;
  }

  clear(topicId: string): number {
    const all = this.read();
    const kept = all.filter((note) => note.topicId !== topicId);
    this.write(kept);
    return all.length - kept.length;
  }
}
