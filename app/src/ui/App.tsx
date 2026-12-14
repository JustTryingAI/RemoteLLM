import { token } from '../api';
import { useRoute } from '../router';
import { useApp } from '../store';
import { ArchiveScreen } from './ArchiveScreen';
import { ChatScreen } from './ChatScreen';
import { ConnectScreen } from './ConnectScreen';
import { ImportScreen } from './ImportScreen';
import { ListScreen } from './ListScreen';
import { NewChatScreen } from './NewChatScreen';

export function App() {
  const conn = useApp((s) => s.conn);
  const demo = useApp((s) => s.demo);
  const agent = useApp((s) => s.agent);
  const route = useRoute();

  if (!demo && (!token.get() || conn === 'unauthorized')) return <ConnectScreen rejected={conn === 'unauthorized'} />;

  switch (route.name) {
    case 'chat':
      return <ChatScreen key={route.id} id={route.id} />;
    case 'new':
      return <NewChatScreen key={`${agent.id}:${route.projectId ?? ''}`} projectId={route.projectId} />;
    case 'import':
      return <ImportScreen projectId={route.projectId} />;
    case 'archive':
      return <ArchiveScreen />;
    default:
      return <ListScreen />;
  }
}
