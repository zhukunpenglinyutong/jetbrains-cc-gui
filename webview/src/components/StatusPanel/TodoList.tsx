import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TodoItem } from '../../types';
import { statusClassMap, statusIconMap } from './types';

interface TodoListProps {
  todos: TodoItem[];
  isStreaming?: boolean;
}

const TodoList = memo(({ todos, isStreaming = false }: TodoListProps) => {
  const { t } = useTranslation();

  if (todos.length === 0) {
    return <div className="status-panel-empty">{t('statusPanel.noTodos')}</div>;
  }

  return (
    <div className="status-panel-todo-list">
      {todos.map((todo, index) => {
        const status = todo.status ?? 'pending';
        const statusClass = statusClassMap[status] ?? '';
        const iconClass = statusIconMap[status] ?? '';
        const hasBlockedBy = todo.blockedBy && todo.blockedBy.length > 0;
        // Plan snapshots can repeat titles and omit task IDs.
        const key = todo.id ? `id-${todo.id}` : `step-${index}`;

        return (
          <div key={key} className={`status-panel-todo-item ${statusClass}`}>
            <div className={`status-panel-todo-icon ${statusClass}${status === 'in_progress' && isStreaming ? ' is-streaming' : ''}`}>
              <span className={`codicon ${iconClass}`} />
            </div>
            <div className="status-panel-todo-content">
              {todo.content}
              {hasBlockedBy && (
                <span className="status-panel-todo-blocked" title={t('statusPanel.blockedBy', { ids: todo.blockedBy!.join(', ') })}>
                  {' '}<span className="codicon codicon-circle-slash" />{todo.blockedBy!.map((id) => `#${id}`).join(',')}
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
});

TodoList.displayName = 'TodoList';

export default TodoList;
