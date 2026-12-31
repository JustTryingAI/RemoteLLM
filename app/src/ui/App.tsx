import { useState } from 'preact/hooks';
import { Empty, Icon } from './common';
import { token } from '../api';
import { useRoute } from '../router';
import { useApp } from '../store';
import { ArchiveScreen } from './ArchiveScreen';
import { ChatScreen } from './ChatScreen';
import { ConnectScreen } from './ConnectScreen';
import { ImportScreen } from './ImportScreen';
import { ListScreen } from './ListScreen';
import { NewChatScreen } from './NewChatScreen';
import { currentFile } from '../files';
import { Reader } from './Reader';
import { t } from '../i18n';

export function App() {
  const conn = useApp((s) => s.conn);
  const demo = useApp((s) => s.demo);
  const agent = useApp((s) => s.agent);
  const pairing = useApp((s) => s.pairing);
  const route = useRoute();
  const file = currentFile();
  const [compact, setCompact] = useState(false);
  const [hideList, setHideList] = useState(false);
  const chatId = route.name === 'chat' ? route.id : undefined;
  const collapsed = !!chatId && hideList;

  if (!demo && (pairing || !token.get() || conn === 'unauthorized')) {
    return <ConnectScreen rejected={conn === 'unauthorized'} pairing={pairing} />;
  }

  // The route owns the detail screen. Resizing only changes which panes are visible.
  return (
    <div class="workspace" data-detail={route.name} data-compact={compact} data-folded={collapsed}>
      {file && <Reader key={location.hash} target={file} />}
      <ListScreen
        activeId={chatId}
        compact={compact}
        toggleProjects={() => setCompact(value => !value)}
        revealList={() => setHideList(false)}
      />
      <div class="detail">
        {route.name === 'chat' && (
          <ChatScreen key={route.id} id={route.id} covered={!!route.subagent} listHidden={collapsed} toggleList={() => setHideList(value => !value)} />
        )}
        {/* Чат под лентой субагента остаётся на месте: «Назад» вернёт туда же, где его оставили. */}
        {route.name === 'chat' && route.subagent && <ChatScreen key={`${route.id}/${route.subagent}`} id={route.id} subagentId={route.subagent} />}
        {route.name === 'new' && <NewChatScreen key={`${agent.id}:${route.projectId ?? ''}`} projectId={route.projectId} />}
        {route.name === 'import' && <ImportScreen projectId={route.projectId} />}
        {route.name === 'archive' && <ArchiveScreen />}
        {route.name === 'list' && (
          <div class="welcome">
            <Icon name="layers" size={40} />
            <Empty title={t('app.pickChat')} text={t('app.pickChatText')} />
          </div>
        )}
      </div>
    </div>
  );
}
