import Play from 'kubai-icons-react/line/icons/play';
import ListboxSelect from '../shared/ListboxSelect';
import styles from './style.module.less';

/** Upward-opening custom select for sound selection (avoids JCEF clipping) */
export const SoundSelectUpward = ({
  label,
  value,
  onChange,
  options,
  onTestSound,
  testSoundLabel,
}: {
  label: string;
  value: string;
  onChange: (val: string) => void;
  options: { value: string; label: string }[];
  onTestSound: () => void;
  testSoundLabel: string;
}) => {
  return (
    <div className={styles.soundSelectRow}>
      <ListboxSelect value={value} onChange={onChange} options={options} placement="up" ariaLabel={label} />
      <button type="button" className={styles.soundTestBtn} onClick={onTestSound}
        title={testSoundLabel} aria-label={testSoundLabel}>
        <Play size={15} trigger="parent" />
      </button>
    </div>
  );
};
