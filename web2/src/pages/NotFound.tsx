import { Icon } from '../components/Icon';
import styles from './NotFound.module.css';

/** A path that names no page. */
export function NotFound() {
  return (
    <div class={styles.page}>
      <div class="card">
        <Icon name="search" size={28} />
        <h1>No page here</h1>
        <p class="muted">The address names nothing this Nine knows. It may have been renamed or removed.</p>
        <a class="button" href="/">
          Back to Agents
        </a>
      </div>
    </div>
  );
}
