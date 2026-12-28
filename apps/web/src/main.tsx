import './compat';
import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './style.css';
import './passkey.css';

class StartupBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.error('Carepoint failed to start the workspace.', error);
  }

  render() {
    if (this.state.failed) {
      return <main className="startup-fallback"><h1>Carepoint could not open this page</h1><p>Refresh the page. If the problem continues, send this screen to your administrator.</p><a href="/">Reload Carepoint</a></main>;
    }
    return this.props.children;
  }
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<React.StrictMode><StartupBoundary><App /></StartupBoundary></React.StrictMode>);
