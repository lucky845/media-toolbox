import { useEffect, useState } from 'react';
import { Layout } from './layout/Layout';
import { ImagePage } from '@/features/image/ImagePage';
import { PdfPage } from '@/features/pdf/PdfPage';
import { VideoPage } from '@/features/video/VideoPage';
import { DocumentsPage } from '@/features/documents/DocumentsPage';
import { CapabilitiesPage } from '@/features/help/CapabilitiesPage';
import { SettingsPage } from '@/features/settings/SettingsPage';
import { TaskCenterPage } from '@/features/tasks/TaskCenterPage';
import { resolveRoute, TOOL_GROUPS, type Route } from './navigation';

function Workspace({ route, lastToolHref }: { route: Route; lastToolHref: string }) {
  switch (route.group) {
    case 'image': return <ImagePage section={route.section} />;
    case 'pdf': return <PdfPage action={route.section} />;
    case 'video': return <VideoPage />;
    case 'documents': return <DocumentsPage key={route.section} direction={route.section} />;
    case 'help': return <CapabilitiesPage />;
    case 'tasks': return <TaskCenterPage section={route.section} lastToolHref={lastToolHref} />;
    case 'settings': return <SettingsPage />;
  }
}

function readWorkspace(lastToolHref = '#/image/all') {
  const route = resolveRoute(window.location.hash);
  return {
    route,
    lastToolHref: TOOL_GROUPS.some((group) => group.id === route.group)
      ? `#/${route.group}/${route.section}`
      : lastToolHref,
  };
}

export default function App() {
  const [{ route, lastToolHref }, setWorkspace] = useState(readWorkspace);
  useEffect(() => {
    const onHashChange = () => setWorkspace(({ lastToolHref }) => readWorkspace(lastToolHref));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  return <Layout route={route}><Workspace route={route} lastToolHref={lastToolHref} /></Layout>;
}
