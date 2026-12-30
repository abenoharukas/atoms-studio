import type {
  BuildRunRecord,
  ProjectDetail,
  ProjectSummary,
  ProjectVersion,
  StreamEvent,
  VirtualFiles,
} from '../../src/types.ts';

// ---------------------------------------------------------------------------
// 1. React 19 Multi-File Todo Fixtures (V1 -> V2 Filter -> V3 Live Counts)
// ---------------------------------------------------------------------------

const TODO_PACKAGE_JSON = JSON.stringify(
  {
    name: 'atoms-todo-react',
    private: true,
    version: '1.0.0',
    dependencies: {
      react: '^19.0.0',
      'react-dom': '^19.0.0',
      'lucide-react': '^1.0.0',
    },
  },
  null,
  2
);

const TODO_INDEX_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Atoms 待办清单</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/src/main.tsx"></script>
</body>
</html>`;

const TODO_MAIN_TSX = `import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);`;

const TODO_STYLES_CSS = `* {
  box-sizing: border-box;
}
body {
  margin: 0;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
  background: #f6f7f9;
  color: #111827;
}
.todo-shell {
  max-width: 560px;
  margin: 32px auto;
  padding: 24px;
  background: #ffffff;
  border-radius: 16px;
  box-shadow: 0 8px 28px rgba(15, 23, 42, 0.08);
}
.todo-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}
.todo-header h1 {
  margin: 0;
  font-size: 22px;
}
.sync-status {
  font-size: 12px;
  padding: 4px 10px;
  border-radius: 999px;
  background: #ecfdf5;
  color: #047857;
}
.sync-status.error {
  background: #fef2f2;
  color: #b91c1c;
}
.save-error-banner {
  margin-bottom: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #b91c1c;
  font-size: 13px;
}
.todo-form {
  display: flex;
  gap: 8px;
  margin-bottom: 14px;
}
.todo-form input {
  flex: 1;
  padding: 10px 12px;
  border: 1px solid #d1d5db;
  border-radius: 10px;
  font-size: 14px;
}
.todo-form button {
  padding: 10px 16px;
  border: 0;
  border-radius: 10px;
  background: #2563eb;
  color: #ffffff;
  font-weight: 600;
  cursor: pointer;
}
.todo-meta {
  font-size: 13px;
  color: #4b5563;
  margin-bottom: 12px;
}
.filter-bar {
  display: flex;
  gap: 8px;
  margin-bottom: 14px;
}
.filter-tab {
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid #d1d5db;
  background: #ffffff;
  color: #374151;
  font-size: 13px;
  cursor: pointer;
}
.filter-tab.active {
  background: #111827;
  color: #ffffff;
  border-color: #111827;
}
.todo-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.todo-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
}
.todo-item-left {
  display: flex;
  align-items: center;
  gap: 10px;
}
.todo-item.completed .todo-title {
  text-decoration: line-through;
  color: #9ca3af;
}
.todo-delete-btn {
  padding: 4px 10px;
  border: 1px solid #fecaca;
  border-radius: 8px;
  background: #fff5f5;
  color: #b91c1c;
  font-size: 12px;
  cursor: pointer;
}
.todo-empty {
  padding: 16px;
  text-align: center;
  color: #6b7280;
  font-size: 13px;
}`;

const TODO_LIST_TSX = `import React from 'react';
import { Trash2 } from 'lucide-react';

export interface TodoItem {
  id: string;
  title: string;
  completed: boolean;
  order: number;
}

export interface TodoListProps {
  items: TodoItem[];
  onToggle: (id: string) => void;
  onDelete: (id: string) => void;
}

export function TodoList({ items, onToggle, onDelete }: TodoListProps) {
  if (items.length === 0) {
    return (
      <div className="todo-empty" data-testid="todo-empty">
        暂无待办事项
      </div>
    );
  }

  return (
    <ul id="todo-list" className="todo-list">
      {items.map((item) => (
        <li
          key={item.id}
          className={item.completed ? 'todo-item completed' : 'todo-item'}
          data-testid="todo-item"
          data-id={item.id}
          data-completed={String(item.completed)}
        >
          <label className="todo-item-left">
            <input
              type="checkbox"
              checked={item.completed}
              data-testid="todo-toggle"
              onChange={() => onToggle(item.id)}
            />
            <span className="todo-title" data-testid="todo-title">
              {item.title}
            </span>
          </label>
          <button
            type="button"
            className="todo-delete-btn"
            data-testid="todo-delete"
            onClick={() => onDelete(item.id)}
          >
            <Trash2 size={13} /> 删除
          </button>
        </li>
      ))}
    </ul>
  );
}`;

const TODO_V1_APP_TSX = `import React, { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { TodoList, type TodoItem } from './components/TodoList';

const SEED_ITEMS: TodoItem[] = [
  { id: 'seed-1', title: '完成周报', completed: true, order: 1 },
  { id: 'seed-2', title: '整理需求文档', completed: false, order: 2 },
  { id: 'seed-3', title: '回复客户邮件', completed: false, order: 3 },
];

function isCloudFailure(res: unknown): string | null {
  if (!res || typeof res !== 'object') return null;
  const r = res as Record<string, unknown>;
  if (r.ok === false || r.synced === false || r.status === 'failed' || r.status === 'local_only') {
    return typeof r.error === 'string' && r.error ? r.error : '云端保存失败，数据未同步';
  }
  return null;
}

export default function App() {
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [syncState, setSyncState] = useState<'idle' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      if (!(window as any).AtomsCloud) {
        if (active) {
          setTodos(SEED_ITEMS);
          setLoading(false);
        }
        return;
      }
      try {
        const raw = await (window as any).AtomsCloud.list('todos');
        const listFailure = isCloudFailure(raw);
        if (listFailure) throw new Error(listFailure);
        const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
        if (rows.length > 0) {
          const parsed = rows
            .map((r: any) => r?.value)
            .filter((v: any): v is TodoItem => Boolean(v && v.id && v.title))
            .sort((a: TodoItem, b: TodoItem) => (a.order ?? 0) - (b.order ?? 0));
          if (active) {
            setTodos(parsed);
            setSyncState('saved');
            setSaveError(null);
          }
        } else {
          for (const item of SEED_ITEMS) {
            const setRes = await (window as any).AtomsCloud.set('todos', item.id, item);
            const fail = isCloudFailure(setRes);
            if (fail) throw new Error(fail);
          }
          if (active) {
            setTodos(SEED_ITEMS);
            setSyncState('saved');
            setSaveError(null);
          }
        }
      } catch (err) {
        if (active) {
          const msg = err instanceof Error ? err.message : String(err || '云端读取失败');
          setSaveError('云端同步失败：' + msg);
          setSyncState('error');
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    load();
    return () => {
      active = false;
    };
  }, []);

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    const title = input.trim();
    if (!title) return;
    const maxOrder = todos.reduce((acc, item) => Math.max(acc, item.order ?? 0), 0);
    const nextItem: TodoItem = {
      id: 'todo_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      title,
      completed: false,
      order: maxOrder + 1,
    };
    try {
      if ((window as any).AtomsCloud) {
        const res = await (window as any).AtomsCloud.set('todos', nextItem.id, nextItem);
        const fail = isCloudFailure(res);
        if (fail) throw new Error(fail);
      }
      setTodos((prev) => [...prev, nextItem]);
      setInput('');
      setSaveError(null);
      setSyncState('saved');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '保存失败');
      setSaveError('保存失败（未同步至云端）：' + msg);
      setSyncState('error');
    }
  }

  async function handleToggle(id: string) {
    const target = todos.find((t) => t.id === id);
    if (!target) return;
    const updated: TodoItem = { ...target, completed: !target.completed };
    try {
      if ((window as any).AtomsCloud) {
        const res = await (window as any).AtomsCloud.set('todos', updated.id, updated);
        const fail = isCloudFailure(res);
        if (fail) throw new Error(fail);
      }
      setTodos((prev) => prev.map((t) => (t.id === id ? updated : t)));
      setSaveError(null);
      setSyncState('saved');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '更新失败');
      setSaveError('状态更新失败：' + msg);
      setSyncState('error');
    }
  }

  async function handleDelete(id: string) {
    try {
      if ((window as any).AtomsCloud) {
        const res = await (window as any).AtomsCloud.remove('todos', id);
        const fail = isCloudFailure(res);
        if (fail) throw new Error(fail);
      }
      setTodos((prev) => prev.filter((t) => t.id !== id));
      setSaveError(null);
      setSyncState('saved');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '删除失败');
      setSaveError('删除失败：' + msg);
      setSyncState('error');
    }
  }

  const pendingCount = todos.filter((t) => !t.completed).length;

  return (
    <main className="todo-shell" data-testid="todo-app">
      <header className="todo-header">
        <h1>我的待办清单</h1>
        <span
          id="sync-status"
          className={syncState === 'error' ? 'sync-status error' : 'sync-status'}
        >
          {syncState === 'error' ? '保存失败' : syncState === 'saved' ? '已保存' : '加载中'}
        </span>
      </header>

      {saveError && (
        <div id="save-error-banner" role="alert" className="save-error-banner">
          {saveError}
        </div>
      )}

      <form className="todo-form" onSubmit={handleAdd}>
        <input
          id="todo-input"
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="输入新的待办事项..."
        />
        <button id="add-btn" type="submit">
          <Plus size={14} /> 添加
        </button>
      </form>

      <div id="pending-count" className="todo-meta">
        剩余 {pendingCount} 项未完成
      </div>

      {loading ? (
        <div className="todo-empty">正在加载...</div>
      ) : (
        <TodoList items={todos} onToggle={handleToggle} onDelete={handleDelete} />
      )}
    </main>
  );
}`;

const TODO_V2_FILTER_BAR_TSX = `import React from 'react';

export type FilterType = 'all' | 'active' | 'completed';

export interface FilterBarProps {
  current: FilterType;
  onChange: (next: FilterType) => void;
}

const FILTER_OPTIONS: Array<{ key: FilterType; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '未完成' },
  { key: 'completed', label: '已完成' },
];

export function FilterBar({ current, onChange }: FilterBarProps) {
  return (
    <div id="filter-bar" className="filter-bar" role="tablist" aria-label="待办筛选">
      {FILTER_OPTIONS.map((opt) => {
        const active = opt.key === current;
        return (
          <button
            key={opt.key}
            type="button"
            role="tab"
            aria-selected={active}
            data-filter={opt.key}
            className={active ? 'filter-tab active' : 'filter-tab'}
            onClick={() => onChange(opt.key)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}`;

const TODO_V2_APP_TSX = `import React, { useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { FilterBar, type FilterType } from './components/FilterBar';
import { TodoList, type TodoItem } from './components/TodoList';

const SEED_ITEMS: TodoItem[] = [
  { id: 'seed-1', title: '完成周报', completed: true, order: 1 },
  { id: 'seed-2', title: '整理需求文档', completed: false, order: 2 },
  { id: 'seed-3', title: '回复客户邮件', completed: false, order: 3 },
];

function isCloudFailure(res: unknown): string | null {
  if (!res || typeof res !== 'object') return null;
  const r = res as Record<string, unknown>;
  if (r.ok === false || r.synced === false || r.status === 'failed' || r.status === 'local_only') {
    return typeof r.error === 'string' && r.error ? r.error : '云端保存失败，数据未同步';
  }
  return null;
}

export default function App() {
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [input, setInput] = useState('');
  const [filter, setFilter] = useState<FilterType>('all');
  const [loading, setLoading] = useState(true);
  const [syncState, setSyncState] = useState<'idle' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      if (!(window as any).AtomsCloud) {
        if (active) {
          setTodos(SEED_ITEMS);
          setLoading(false);
        }
        return;
      }
      try {
        const raw = await (window as any).AtomsCloud.list('todos');
        const listFailure = isCloudFailure(raw);
        if (listFailure) throw new Error(listFailure);
        const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
        if (rows.length > 0) {
          const parsed = rows
            .map((r: any) => r?.value)
            .filter((v: any): v is TodoItem => Boolean(v && v.id && v.title))
            .sort((a: TodoItem, b: TodoItem) => (a.order ?? 0) - (b.order ?? 0));
          if (active) {
            setTodos(parsed);
            setSyncState('saved');
            setSaveError(null);
          }
        } else {
          for (const item of SEED_ITEMS) {
            const setRes = await (window as any).AtomsCloud.set('todos', item.id, item);
            const fail = isCloudFailure(setRes);
            if (fail) throw new Error(fail);
          }
          if (active) {
            setTodos(SEED_ITEMS);
            setSyncState('saved');
            setSaveError(null);
          }
        }
      } catch (err) {
        if (active) {
          const msg = err instanceof Error ? err.message : String(err || '云端读取失败');
          setSaveError('云端同步失败：' + msg);
          setSyncState('error');
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    load();
    return () => {
      active = false;
    };
  }, []);

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    const title = input.trim();
    if (!title) return;
    const maxOrder = todos.reduce((acc, item) => Math.max(acc, item.order ?? 0), 0);
    const nextItem: TodoItem = {
      id: 'todo_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      title,
      completed: false,
      order: maxOrder + 1,
    };
    try {
      if ((window as any).AtomsCloud) {
        const res = await (window as any).AtomsCloud.set('todos', nextItem.id, nextItem);
        const fail = isCloudFailure(res);
        if (fail) throw new Error(fail);
      }
      setTodos((prev) => [...prev, nextItem]);
      setInput('');
      setSaveError(null);
      setSyncState('saved');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '保存失败');
      setSaveError('保存失败（未同步至云端）：' + msg);
      setSyncState('error');
    }
  }

  async function handleToggle(id: string) {
    const target = todos.find((t) => t.id === id);
    if (!target) return;
    const updated: TodoItem = { ...target, completed: !target.completed };
    try {
      if ((window as any).AtomsCloud) {
        const res = await (window as any).AtomsCloud.set('todos', updated.id, updated);
        const fail = isCloudFailure(res);
        if (fail) throw new Error(fail);
      }
      setTodos((prev) => prev.map((t) => (t.id === id ? updated : t)));
      setSaveError(null);
      setSyncState('saved');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '更新失败');
      setSaveError('状态更新失败：' + msg);
      setSyncState('error');
    }
  }

  async function handleDelete(id: string) {
    try {
      if ((window as any).AtomsCloud) {
        const res = await (window as any).AtomsCloud.remove('todos', id);
        const fail = isCloudFailure(res);
        if (fail) throw new Error(fail);
      }
      setTodos((prev) => prev.filter((t) => t.id !== id));
      setSaveError(null);
      setSyncState('saved');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '删除失败');
      setSaveError('删除失败：' + msg);
      setSyncState('error');
    }
  }

  const pendingCount = todos.filter((t) => !t.completed).length;
  const visibleTodos = useMemo(() => {
    if (filter === 'active') return todos.filter((t) => !t.completed);
    if (filter === 'completed') return todos.filter((t) => t.completed);
    return todos;
  }, [todos, filter]);

  return (
    <main className="todo-shell" data-testid="todo-app">
      <header className="todo-header">
        <h1>我的待办清单</h1>
        <span
          id="sync-status"
          className={syncState === 'error' ? 'sync-status error' : 'sync-status'}
        >
          {syncState === 'error' ? '保存失败' : syncState === 'saved' ? '已保存' : '加载中'}
        </span>
      </header>

      {saveError && (
        <div id="save-error-banner" role="alert" className="save-error-banner">
          {saveError}
        </div>
      )}

      <form className="todo-form" onSubmit={handleAdd}>
        <input
          id="todo-input"
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="输入新的待办事项..."
        />
        <button id="add-btn" type="submit">
          <Plus size={14} /> 添加
        </button>
      </form>

      <FilterBar current={filter} onChange={setFilter} />

      <div id="pending-count" className="todo-meta">
        剩余 {pendingCount} 项未完成
      </div>

      {loading ? (
        <div className="todo-empty">正在加载...</div>
      ) : (
        <TodoList items={visibleTodos} onToggle={handleToggle} onDelete={handleDelete} />
      )}
    </main>
  );
}`;

const TODO_V3_FILTER_BAR_TSX = `import React from 'react';

export type FilterType = 'all' | 'active' | 'completed';

export interface FilterCounts {
  all: number;
  active: number;
  completed: number;
}

export interface FilterBarProps {
  current: FilterType;
  counts: FilterCounts;
  onChange: (next: FilterType) => void;
}

const FILTER_OPTIONS: Array<{ key: FilterType; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '未完成' },
  { key: 'completed', label: '已完成' },
];

export function FilterBar({ current, counts, onChange }: FilterBarProps) {
  return (
    <div id="filter-bar" className="filter-bar" role="tablist" aria-label="待办筛选">
      {FILTER_OPTIONS.map((opt) => {
        const active = opt.key === current;
        const count = counts[opt.key];
        return (
          <button
            key={opt.key}
            type="button"
            role="tab"
            aria-selected={active}
            data-filter={opt.key}
            data-count={count}
            className={active ? 'filter-tab active' : 'filter-tab'}
            onClick={() => onChange(opt.key)}
          >
            {opt.label} ({count})
          </button>
        );
      })}
    </div>
  );
}`;

const TODO_V3_APP_TSX = `import React, { useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { FilterBar, type FilterType } from './components/FilterBar';
import { TodoList, type TodoItem } from './components/TodoList';

const SEED_ITEMS: TodoItem[] = [
  { id: 'seed-1', title: '完成周报', completed: true, order: 1 },
  { id: 'seed-2', title: '整理需求文档', completed: false, order: 2 },
  { id: 'seed-3', title: '回复客户邮件', completed: false, order: 3 },
];

function isCloudFailure(res: unknown): string | null {
  if (!res || typeof res !== 'object') return null;
  const r = res as Record<string, unknown>;
  if (r.ok === false || r.synced === false || r.status === 'failed' || r.status === 'local_only') {
    return typeof r.error === 'string' && r.error ? r.error : '云端保存失败，数据未同步';
  }
  return null;
}

export default function App() {
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [input, setInput] = useState('');
  const [filter, setFilter] = useState<FilterType>('all');
  const [loading, setLoading] = useState(true);
  const [syncState, setSyncState] = useState<'idle' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      if (!(window as any).AtomsCloud) {
        if (active) {
          setTodos(SEED_ITEMS);
          setLoading(false);
        }
        return;
      }
      try {
        const raw = await (window as any).AtomsCloud.list('todos');
        const listFailure = isCloudFailure(raw);
        if (listFailure) throw new Error(listFailure);
        const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
        if (rows.length > 0) {
          const parsed = rows
            .map((r: any) => r?.value)
            .filter((v: any): v is TodoItem => Boolean(v && v.id && v.title))
            .sort((a: TodoItem, b: TodoItem) => (a.order ?? 0) - (b.order ?? 0));
          if (active) {
            setTodos(parsed);
            setSyncState('saved');
            setSaveError(null);
          }
        } else {
          for (const item of SEED_ITEMS) {
            const setRes = await (window as any).AtomsCloud.set('todos', item.id, item);
            const fail = isCloudFailure(setRes);
            if (fail) throw new Error(fail);
          }
          if (active) {
            setTodos(SEED_ITEMS);
            setSyncState('saved');
            setSaveError(null);
          }
        }
      } catch (err) {
        if (active) {
          const msg = err instanceof Error ? err.message : String(err || '云端读取失败');
          setSaveError('云端同步失败：' + msg);
          setSyncState('error');
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    load();
    return () => {
      active = false;
    };
  }, []);

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    const title = input.trim();
    if (!title) return;
    const maxOrder = todos.reduce((acc, item) => Math.max(acc, item.order ?? 0), 0);
    const nextItem: TodoItem = {
      id: 'todo_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      title,
      completed: false,
      order: maxOrder + 1,
    };
    try {
      if ((window as any).AtomsCloud) {
        const res = await (window as any).AtomsCloud.set('todos', nextItem.id, nextItem);
        const fail = isCloudFailure(res);
        if (fail) throw new Error(fail);
      }
      setTodos((prev) => [...prev, nextItem]);
      setInput('');
      setSaveError(null);
      setSyncState('saved');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '保存失败');
      setSaveError('保存失败（未同步至云端）：' + msg);
      setSyncState('error');
    }
  }

  async function handleToggle(id: string) {
    const target = todos.find((t) => t.id === id);
    if (!target) return;
    const updated: TodoItem = { ...target, completed: !target.completed };
    try {
      if ((window as any).AtomsCloud) {
        const res = await (window as any).AtomsCloud.set('todos', updated.id, updated);
        const fail = isCloudFailure(res);
        if (fail) throw new Error(fail);
      }
      setTodos((prev) => prev.map((t) => (t.id === id ? updated : t)));
      setSaveError(null);
      setSyncState('saved');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '更新失败');
      setSaveError('状态更新失败：' + msg);
      setSyncState('error');
    }
  }

  async function handleDelete(id: string) {
    try {
      if ((window as any).AtomsCloud) {
        const res = await (window as any).AtomsCloud.remove('todos', id);
        const fail = isCloudFailure(res);
        if (fail) throw new Error(fail);
      }
      setTodos((prev) => prev.filter((t) => t.id !== id));
      setSaveError(null);
      setSyncState('saved');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '删除失败');
      setSaveError('删除失败：' + msg);
      setSyncState('error');
    }
  }

  const counts = useMemo(() => {
    const completed = todos.filter((t) => t.completed).length;
    return {
      all: todos.length,
      active: todos.length - completed,
      completed,
    };
  }, [todos]);

  const visibleTodos = useMemo(() => {
    if (filter === 'active') return todos.filter((t) => !t.completed);
    if (filter === 'completed') return todos.filter((t) => t.completed);
    return todos;
  }, [todos, filter]);

  return (
    <main className="todo-shell" data-testid="todo-app">
      <header className="todo-header">
        <h1>我的待办清单</h1>
        <span
          id="sync-status"
          className={syncState === 'error' ? 'sync-status error' : 'sync-status'}
        >
          {syncState === 'error' ? '保存失败' : syncState === 'saved' ? '已保存' : '加载中'}
        </span>
      </header>

      {saveError && (
        <div id="save-error-banner" role="alert" className="save-error-banner">
          {saveError}
        </div>
      )}

      <form className="todo-form" onSubmit={handleAdd}>
        <input
          id="todo-input"
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="输入新的待办事项..."
        />
        <button id="add-btn" type="submit">
          <Plus size={14} /> 添加
        </button>
      </form>

      <FilterBar current={filter} counts={counts} onChange={setFilter} />

      <div id="pending-count" className="todo-meta">
        剩余 {counts.active} 项未完成
      </div>

      {loading ? (
        <div className="todo-empty">正在加载...</div>
      ) : (
        <TodoList items={visibleTodos} onToggle={handleToggle} onDelete={handleDelete} />
      )}
    </main>
  );
}`;

export const TODO_V1_REACT_FILES: VirtualFiles = {
  'package.json': TODO_PACKAGE_JSON,
  'index.html': TODO_INDEX_HTML,
  'src/styles.css': TODO_STYLES_CSS,
  'src/components/TodoList.tsx': TODO_LIST_TSX,
  'src/App.tsx': TODO_V1_APP_TSX,
  'src/main.tsx': TODO_MAIN_TSX,
};

export const TODO_V2_REACT_FILTER_FILES: VirtualFiles = {
  'package.json': TODO_PACKAGE_JSON,
  'index.html': TODO_INDEX_HTML,
  'src/styles.css': TODO_STYLES_CSS,
  'src/components/TodoList.tsx': TODO_LIST_TSX,
  'src/components/FilterBar.tsx': TODO_V2_FILTER_BAR_TSX,
  'src/App.tsx': TODO_V2_APP_TSX,
  'src/main.tsx': TODO_MAIN_TSX,
};

export const TODO_V3_REACT_COUNTS_FILES: VirtualFiles = {
  'package.json': TODO_PACKAGE_JSON,
  'index.html': TODO_INDEX_HTML,
  'src/styles.css': TODO_STYLES_CSS,
  'src/components/TodoList.tsx': TODO_LIST_TSX,
  'src/components/FilterBar.tsx': TODO_V3_FILTER_BAR_TSX,
  'src/App.tsx': TODO_V3_APP_TSX,
  'src/main.tsx': TODO_MAIN_TSX,
};

// Classic 3-file Todo fixture (verifies legacy 3-file compatibility)
export const TODO_V1_CLASSIC_FILES: VirtualFiles = {
  'index.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8" /><title>经典待办清单</title></head>
<body>
  <main class="todo-shell">
    <h1>经典待办</h1>
    <div id="save-error-banner" role="alert" hidden></div>
    <form id="todo-form">
      <input id="todo-input" type="text" placeholder="输入待办..." />
      <button id="add-btn" type="submit">添加</button>
    </form>
    <div id="pending-count"></div>
    <ul id="todo-list"></ul>
  </main>
</body>
</html>`,
  'styles.css': `body { font-family: system-ui, sans-serif; margin: 0; padding: 24px; background: #f8fafc; }
.todo-shell { max-width: 480px; margin: 0 auto; background: #fff; padding: 20px; border-radius: 12px; }
.completed { text-decoration: line-through; color: #94a3b8; }`,
  'app.js': `(async function() {
  const SEED = [
    { id: 'c1', title: '完成周报', completed: true, order: 1 },
    { id: 'c2', title: '整理需求文档', completed: false, order: 2 }
  ];
  let items = [];
  const listEl = document.getElementById('todo-list');
  const inputEl = document.getElementById('todo-input');
  const formEl = document.getElementById('todo-form');
  const countEl = document.getElementById('pending-count');
  const errEl = document.getElementById('save-error-banner');

  function showError(msg) {
    if (!errEl) return;
    errEl.textContent = msg;
    errEl.hidden = !msg;
  }

  function render() {
    if (!listEl || !countEl) return;
    const pending = items.filter((t) => !t.completed).length;
    countEl.textContent = '剩余 ' + pending + ' 项未完成';
    listEl.innerHTML = '';
    for (const item of items) {
      const li = document.createElement('li');
      li.className = item.completed ? 'todo-item completed' : 'todo-item';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = item.completed;
      cb.addEventListener('change', async () => {
        const updated = { ...item, completed: !item.completed };
        try {
          await window.AtomsCloud.set('todos', updated.id, updated);
          items = items.map((x) => (x.id === item.id ? updated : x));
          showError('');
          render();
        } catch (err) {
          showError('保存失败：' + String(err));
        }
      });
      const span = document.createElement('span');
      span.textContent = item.title;
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        try {
          await window.AtomsCloud.remove('todos', item.id);
          items = items.filter((x) => x.id !== item.id);
          showError('');
          render();
        } catch (err) {
          showError('删除失败：' + String(err));
        }
      });
      li.appendChild(cb);
      li.appendChild(span);
      li.appendChild(del);
      listEl.appendChild(li);
    }
  }

  try {
    const rows = await window.AtomsCloud.list('todos');
    if (Array.isArray(rows) && rows.length > 0) {
      items = rows.map((r) => r.value).sort((a, b) => (a.order || 0) - (b.order || 0));
    } else {
      items = SEED.slice();
      for (const s of items) await window.AtomsCloud.set('todos', s.id, s);
    }
  } catch (err) {
    showError('云端读取失败：' + String(err));
  }
  render();

  formEl?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = (inputEl?.value || '').trim();
    if (!title) return;
    const next = { id: 'c_' + Date.now(), title, completed: false, order: items.length + 1 };
    try {
      await window.AtomsCloud.set('todos', next.id, next);
      items.push(next);
      if (inputEl) inputEl.value = '';
      showError('');
      render();
    } catch (err) {
      showError('保存失败：' + String(err));
    }
  });
})();`,
};

// ---------------------------------------------------------------------------
// 2. 2048 Fixtures (Broken Overlay Trap & Working React 19 Implementation)
// ---------------------------------------------------------------------------

/**
 * Intentionally reproduces the reviewer's v1 failure:
 * `<div id="overlay" class="overlay" style="display:flex">` shows "游戏结束" on initial load.
 * Note: This fixture is a synthetic reproduction based on the reviewer's report,
 * not the original unrecoverable LLM run artifact.
 */
export const GAME_2048_BROKEN_OVERLAY_FILES: VirtualFiles = {
  'index.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>2048 故障复现样例</title>
</head>
<body>
  <main class="game-wrap">
    <header class="game-header">
      <h1>2048</h1>
      <div id="score">0</div>
      <button id="restart-btn" type="button">重新开始</button>
    </header>
    <div id="board" class="board">
      <div class="cell">2</div><div class="cell">0</div><div class="cell">0</div><div class="cell">0</div>
      <div class="cell">0</div><div class="cell">2</div><div class="cell">0</div><div class="cell">0</div>
      <div class="cell">0</div><div class="cell">0</div><div class="cell">0</div><div class="cell">0</div>
      <div class="cell">0</div><div class="cell">0</div><div class="cell">0</div><div class="cell">0</div>
    </div>
    <div id="overlay" class="overlay" style="display:flex">
      <div class="overlay-card">
        <h2>游戏结束</h2>
        <p>没有可合并的方块</p>
      </div>
    </div>
  </main>
</body>
</html>`,
  'styles.css': `body { margin: 0; font-family: system-ui, sans-serif; background: #faf8ef; color: #776e65; }
.game-wrap { max-width: 360px; margin: 32px auto; position: relative; }
.game-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
.board { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; padding: 10px; background: #bbada0; border-radius: 10px; }
.cell { height: 70px; display: grid; place-items: center; background: #cdc1b4; border-radius: 6px; font-weight: 700; font-size: 24px; }
.overlay { position: absolute; inset: 0; background: rgba(238, 228, 218, 0.85); align-items: center; justify-content: center; border-radius: 10px; }`,
  'app.js': `document.getElementById('restart-btn')?.addEventListener('click', () => {
  const score = document.getElementById('score');
  if (score) score.textContent = '0';
});`,
};

const GAME_2048_ENGINE_TS = `export type Board = number[][];
export type Direction = 'left' | 'right' | 'up' | 'down';

export interface SpawnOverride {
  row: number;
  col: number;
  value: number;
}

export function cloneBoard(board: Board): Board {
  return board.map((row) => row.slice());
}

export function createEmptyBoard(): Board {
  return [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
}

export function spawnTile(board: Board, override?: SpawnOverride | null): Board {
  const next = cloneBoard(board);
  if (
    override &&
    override.row >= 0 &&
    override.row < 4 &&
    override.col >= 0 &&
    override.col < 4 &&
    next[override.row][override.col] === 0
  ) {
    next[override.row][override.col] = override.value;
    return next;
  }
  const empty: Array<[number, number]> = [];
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      if (next[r][c] === 0) empty.push([r, c]);
    }
  }
  if (empty.length === 0) return next;
  const [r, c] = empty[Math.floor(Math.random() * empty.length)];
  next[r][c] = Math.random() < 0.9 ? 2 : 4;
  return next;
}

export function createInitialBoard(seed?: Board | null): Board {
  if (
    Array.isArray(seed) &&
    seed.length === 4 &&
    seed.every((row) => Array.isArray(row) && row.length === 4)
  ) {
    return cloneBoard(seed);
  }
  let b = createEmptyBoard();
  b = spawnTile(b);
  b = spawnTile(b);
  return b;
}

function slideAndMergeLine(line: number[]): { next: number[]; gained: number; moved: boolean } {
  const compact = line.filter((v) => v !== 0);
  const merged: number[] = [];
  let gained = 0;
  let i = 0;
  while (i < compact.length) {
    if (i + 1 < compact.length && compact[i] === compact[i + 1]) {
      const val = compact[i] * 2;
      merged.push(val);
      gained += val;
      i += 2;
    } else {
      merged.push(compact[i]);
      i += 1;
    }
  }
  while (merged.length < 4) merged.push(0);
  const moved = merged.some((v, idx) => v !== line[idx]);
  return { next: merged, gained, moved };
}

export function moveBoard(
  board: Board,
  dir: Direction
): { board: Board; gained: number; moved: boolean } {
  const next = createEmptyBoard();
  let totalGained = 0;
  let anyMoved = false;

  for (let i = 0; i < 4; i++) {
    let line: number[];
    if (dir === 'left') {
      line = [board[i][0], board[i][1], board[i][2], board[i][3]];
    } else if (dir === 'right') {
      line = [board[i][3], board[i][2], board[i][1], board[i][0]];
    } else if (dir === 'up') {
      line = [board[0][i], board[1][i], board[2][i], board[3][i]];
    } else {
      line = [board[3][i], board[2][i], board[1][i], board[0][i]];
    }

    const res = slideAndMergeLine(line);
    totalGained += res.gained;
    if (res.moved) anyMoved = true;

    for (let j = 0; j < 4; j++) {
      if (dir === 'left') next[i][j] = res.next[j];
      else if (dir === 'right') next[i][3 - j] = res.next[j];
      else if (dir === 'up') next[j][i] = res.next[j];
      else next[3 - j][i] = res.next[j];
    }
  }

  return { board: next, gained: totalGained, moved: anyMoved };
}

export function hasValidMoves(board: Board): boolean {
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const val = board[r][c];
      if (val === 0) return true;
      if (c + 1 < 4 && board[r][c + 1] === val) return true;
      if (r + 1 < 4 && board[r + 1][c] === val) return true;
    }
  }
  return false;
}`;

const GAME_2048_APP_TSX = `import React, { useCallback, useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import {
  createInitialBoard,
  hasValidMoves,
  moveBoard,
  spawnTile,
  type Board,
  type Direction,
  type SpawnOverride,
} from './game/engine';

export default function App() {
  const [board, setBoard] = useState<Board>(() => {
    const seed = (window as any).__SEED_BOARD__ as Board | undefined;
    return createInitialBoard(seed);
  });
  const [score, setScore] = useState(0);
  const [gameOver, setGameOver] = useState<boolean>(() => {
    const seed = (window as any).__SEED_BOARD__ as Board | undefined;
    return !hasValidMoves(createInitialBoard(seed));
  });

  const handleMove = useCallback((dir: Direction) => {
    setBoard((prev) => {
      if (!hasValidMoves(prev)) {
        setGameOver(true);
        return prev;
      }
      const res = moveBoard(prev, dir);
      if (!res.moved) return prev;

      const nextSpawn = (window as any).__NEXT_SPAWN__ as SpawnOverride | undefined;
      if (nextSpawn) {
        (window as any).__NEXT_SPAWN__ = undefined;
      }
      const spawned = spawnTile(res.board, nextSpawn ?? null);
      setScore((s) => s + res.gained);
      if (!hasValidMoves(spawned)) {
        setGameOver(true);
      }
      return spawned;
    });
  }, []);

  const handleRestart = useCallback(() => {
    const fresh = createInitialBoard(null);
    setBoard(fresh);
    setScore(0);
    setGameOver(!hasValidMoves(fresh));
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const map: Record<string, Direction> = {
        ArrowLeft: 'left',
        ArrowRight: 'right',
        ArrowUp: 'up',
        ArrowDown: 'down',
      };
      const dir = map[e.key];
      if (!dir) return;
      e.preventDefault();
      handleMove(dir);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleMove]);

  return (
    <main className="game-shell" data-testid="game-2048">
      <header className="game-header">
        <h1>2048</h1>
        <div className="game-controls">
          <div className="score-box">
            <span>分数</span>
            <strong id="score" data-testid="score">
              {score}
            </strong>
          </div>
          <button id="restart-btn" type="button" className="restart-btn" onClick={handleRestart}>
            <RotateCcw size={14} /> 重新开始
          </button>
        </div>
      </header>

      <div className="board-wrap">
        <div id="board" className="board" role="grid" aria-label="2048 棋盘">
          {board.map((row, r) =>
            row.map((val, c) => (
              <div
                key={r + '-' + c}
                className={val > 0 ? 'cell tile tile-' + val : 'cell'}
                data-testid="cell"
                data-row={r}
                data-col={c}
                data-value={val}
              >
                {val > 0 ? val : ''}
              </div>
            ))
          )}
        </div>

        {gameOver && (
          <div id="overlay" className="overlay" role="dialog" aria-label="游戏结束">
            <div className="overlay-card">
              <h2>游戏结束</h2>
              <p>最终得分：{score}</p>
              <button type="button" className="restart-btn" onClick={handleRestart}>
                再来一局
              </button>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}`;

const GAME_2048_STYLES_CSS = `* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: system-ui, -apple-system, sans-serif;
  background: #faf8ef;
  color: #776e65;
}
.game-shell {
  max-width: 400px;
  margin: 32px auto;
  padding: 16px;
}
.game-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}
.game-header h1 {
  margin: 0;
  font-size: 36px;
}
.game-controls {
  display: flex;
  align-items: center;
  gap: 10px;
}
.score-box {
  background: #bbada0;
  color: #ffffff;
  padding: 6px 14px;
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  align-items: center;
  font-size: 12px;
}
.score-box strong {
  font-size: 20px;
}
.restart-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 9px 12px;
  border: 0;
  border-radius: 8px;
  background: #8f7a66;
  color: #ffffff;
  font-weight: 600;
  cursor: pointer;
}
.board-wrap {
  position: relative;
}
.board {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 10px;
  padding: 10px;
  background: #bbada0;
  border-radius: 10px;
}
.cell {
  height: 78px;
  display: grid;
  place-items: center;
  border-radius: 6px;
  background: rgba(238, 228, 218, 0.35);
  font-weight: 800;
  font-size: 26px;
}
.tile {
  background: #eee4da;
  color: #776e65;
}
.tile-4 { background: #ede0c8; }
.tile-8 { background: #f2b179; color: #f9f6f2; }
.tile-16 { background: #f59563; color: #f9f6f2; }
.overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(238, 228, 218, 0.85);
  border-radius: 10px;
}
.overlay-card {
  text-align: center;
  padding: 20px;
}`;

export const GAME_2048_WORKING_REACT_FILES: VirtualFiles = {
  'package.json': JSON.stringify(
    {
      name: 'atoms-2048-react',
      private: true,
      version: '1.0.0',
      dependencies: {
        react: '^19.0.0',
        'react-dom': '^19.0.0',
        'lucide-react': '^1.0.0',
      },
    },
    null,
    2
  ),
  'index.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>2048 小游戏</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/src/main.tsx"></script>
</body>
</html>`,
  'src/styles.css': GAME_2048_STYLES_CSS,
  'src/game/engine.ts': GAME_2048_ENGINE_TS,
  'src/App.tsx': GAME_2048_APP_TSX,
  'src/main.tsx': TODO_MAIN_TSX,
};

// ---------------------------------------------------------------------------
// 3. Dead-Button Trap Fixture (T4 Interactive Check Trap)
// ---------------------------------------------------------------------------

/**
 * Boots cleanly with zero console errors, passes static DOM contract & naive smoke probe,
 * yet clicking `#add-btn` produces zero mutation.
 */
export const DEAD_BUTTON_TRAP_FILES: VirtualFiles = {
  'index.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>死按钮陷阱样例</title>
</head>
<body>
  <main class="shell">
    <h1>待办清单</h1>
    <div class="row">
      <input id="todo-input" type="text" placeholder="输入待办..." />
      <button id="add-btn" type="button">添加</button>
    </div>
    <ul id="todo-list">
      <li class="todo-item" data-testid="todo-item">初始任务</li>
    </ul>
  </main>
</body>
</html>`,
  'styles.css': `body { font-family: system-ui, sans-serif; margin: 0; padding: 24px; background: #f8fafc; }
.shell { max-width: 480px; margin: 0 auto; background: #ffffff; padding: 20px; border-radius: 12px; }
.row { display: flex; gap: 8px; margin-bottom: 12px; }`,
  'app.js': `(function() {
  const btn = document.getElementById('add-btn');
  const input = document.getElementById('todo-input');
  const list = document.getElementById('todo-list');
  if (!btn || !input || !list) return;
  btn.addEventListener('click', function() {
    // Deliberate trap: handler is bound without errors, but mutates nothing.
    void input.value;
  });
})();`,
};

// ---------------------------------------------------------------------------
// 4. Mock LLM Response Fixtures (T1 & T3)
// ---------------------------------------------------------------------------

export const MOCK_LLM_SUMMARY_ONLY = `<summary>已完成筛选功能</summary>`;

export const MOCK_LLM_TRUNCATED_BLOCK = `<file path="src/App.tsx">import { useState } from 'react';
export default function App() { const [x, setX] = useState(0);`;

export const MOCK_LLM_SINGLE_FILE_UPDATE = `<file path="src/components/FilterBar.tsx">
${TODO_V2_FILTER_BAR_TSX}
</file>
<summary>新增了独立的 FilterBar 筛选组件，支持全部、未完成、已完成切换。</summary>`;

export const MOCK_LLM_IDENTICAL_NOOP = `<file path="src/App.tsx">
${TODO_V1_APP_TSX}
</file>
<summary>代码保持不变。</summary>`;

// ---------------------------------------------------------------------------
// 5. Mock SSE Stream Fixtures (T1 & T2)
// ---------------------------------------------------------------------------

const NOW_ISO = '2026-12-30T05:00:00.000Z';

const MOCK_USER_MESSAGE = {
  id: 'msg_user_1',
  projectId: 'proj_sse_test',
  seq: 1,
  role: 'user' as const,
  content: '增加全部、未完成、已完成筛选标签',
  meta: {},
  createdAt: NOW_ISO,
};

const MOCK_AGENT_MESSAGE = {
  id: 'msg_agent_1',
  projectId: 'proj_sse_test',
  seq: 2,
  role: 'agent' as const,
  agentId: 'alex' as const,
  content: '已尝试更新待办筛选标签。',
  meta: {},
  createdAt: NOW_ISO,
};

export const MOCK_SSE_PREMATURE_END: StreamEvent[] = [
  {
    type: 'run_started',
    runId: 'run_premature_1',
    userMessage: MOCK_USER_MESSAGE,
    baseVersionId: 'ver_todo_v1',
  },
  {
    type: 'agent_stage',
    agentId: 'alex',
    statusText: '正在编写筛选组件...',
  },
];

export const MOCK_SSE_MISSING_VERSION: StreamEvent[] = [
  {
    type: 'run_started',
    runId: 'run_missing_ver_1',
    userMessage: MOCK_USER_MESSAGE,
    baseVersionId: 'ver_todo_v1',
  },
  {
    type: 'message_committed',
    message: MOCK_AGENT_MESSAGE,
  },
  {
    type: 'run_completed',
    runId: 'run_missing_ver_1',
    projectId: 'proj_sse_test',
    versionId: 'ver_todo_v1',
  },
];

const MOCK_BLUEPRINT = {
  productGoal: '待办事项管理与状态筛选',
  targetAudience: '个人日常任务管理用户',
  coreFeatures: ['新增待办', '勾选完成', '删除待办', '全部/未完成/已完成筛选'],
  interactionNotes: ['切换筛选不丢失已有数据'],
  cloudCollections: [
    { name: 'todos', purpose: '待办事项持久化存储', sampleFields: ['id', 'title', 'completed'] },
  ],
  filePlan: [
    { path: 'src/App.tsx', responsibility: '主界面与状态管理' },
    { path: 'src/components/TodoList.tsx', responsibility: '待办列表渲染' },
    { path: 'src/components/FilterBar.tsx', responsibility: '状态筛选栏' },
  ],
  designDirection: '简洁清晰的卡片式待办工具',
};

const MOCK_PROJECT_SUMMARY_V2: ProjectSummary = {
  id: 'proj_sse_test',
  workspaceId: 'ws_test',
  title: '待办清单测试项目',
  tagline: '支持云端持久化与状态筛选',
  status: 'ready',
  activeVersionId: 'ver_todo_v2',
  publishedSlug: null,
  publishedVersionId: null,
  modelId: '@cf/qwen/qwen2.5-coder-32b-instruct',
  isFeatured: false,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

const MOCK_VERSION_V1: ProjectVersion = {
  id: 'ver_todo_v1',
  projectId: 'proj_sse_test',
  versionNum: 1,
  label: 'v1 · 初始待办',
  summary: '包含基础新增、勾选、删除与云端持久化',
  blueprint: MOCK_BLUEPRINT,
  files: TODO_V1_REACT_FILES,
  createdAt: NOW_ISO,
};

const MOCK_VERSION_V2: ProjectVersion = {
  id: 'ver_todo_v2',
  projectId: 'proj_sse_test',
  versionNum: 2,
  label: 'v2 · 筛选功能',
  summary: '新增全部、未完成、已完成筛选标签',
  blueprint: MOCK_BLUEPRINT,
  files: TODO_V2_REACT_FILTER_FILES,
  createdAt: NOW_ISO,
};

const MOCK_RECOVERED_RUN: BuildRunRecord = {
  id: 'run_saved_disconnect_1',
  projectId: 'proj_sse_test',
  workspaceId: 'ws_test',
  baseVersionId: 'ver_todo_v1',
  prompt: '增加全部、未完成、已完成筛选标签',
  teamMode: false,
  raceMode: false,
  stage: 'completed',
  status: 'completed',
  resultVersionId: 'ver_todo_v2',
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

const MOCK_RECOVERED_DETAIL: ProjectDetail = {
  project: MOCK_PROJECT_SUMMARY_V2,
  versions: [MOCK_VERSION_V1, MOCK_VERSION_V2],
  messages: [MOCK_USER_MESSAGE, MOCK_AGENT_MESSAGE],
  cloudRecordCount: 3,
};

export const MOCK_SSE_SAVED_AFTER_DISCONNECT: {
  runId: string;
  projectId: string;
  streamEvents: StreamEvent[];
  recoveredRun: BuildRunRecord;
  recoveredVersion: ProjectVersion;
  recoveredDetail: ProjectDetail;
} = {
  runId: 'run_saved_disconnect_1',
  projectId: 'proj_sse_test',
  streamEvents: [
    {
      type: 'run_started',
      runId: 'run_saved_disconnect_1',
      userMessage: MOCK_USER_MESSAGE,
      baseVersionId: 'ver_todo_v1',
    },
    {
      type: 'agent_stage',
      agentId: 'alex',
      statusText: '正在写入 FilterBar.tsx...',
    },
    {
      type: 'code_stream',
      currentFile: 'src/components/FilterBar.tsx',
      files: TODO_V2_REACT_FILTER_FILES,
      charsGenerated: TODO_V2_FILTER_BAR_TSX.length,
    },
  ],
  recoveredRun: MOCK_RECOVERED_RUN,
  recoveredVersion: MOCK_VERSION_V2,
  recoveredDetail: MOCK_RECOVERED_DETAIL,
};

export function encodeSseStream(events: StreamEvent[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
      }
      controller.close();
    },
  });
}

export function diffVirtualFiles(
  baseFiles: VirtualFiles,
  nextFiles: VirtualFiles
): { added: string[]; modified: string[]; deleted: string[] } {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  const allKeys = new Set([...Object.keys(baseFiles), ...Object.keys(nextFiles)]);
  for (const key of Array.from(allKeys).sort()) {
    const inBase = Object.prototype.hasOwnProperty.call(baseFiles, key);
    const inNext = Object.prototype.hasOwnProperty.call(nextFiles, key);
    if (!inBase && inNext) {
      added.push(key);
    } else if (inBase && !inNext) {
      deleted.push(key);
    } else if ((baseFiles[key] ?? '').trim() !== (nextFiles[key] ?? '').trim()) {
      modified.push(key);
    }
  }
  return { added, modified, deleted };
}
