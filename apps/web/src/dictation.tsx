import { useEffect, useRef, useState } from 'react';
import { Mic } from 'lucide-react';

const Recognition: any =
  typeof window !== 'undefined' ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition : undefined;

/**
 * Speak instead of typing. Words appear in the message box as you say them;
 * tap again, or pause, to stop. Shown only where the browser can listen.
 * Nothing is sent until you press Send.
 */
export function DictateButton({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (text: string) => void;
  disabled?: boolean;
}) {
  const [listening, setListening] = useState(false);
  const [error, setError] = useState('');
  const recognition = useRef<any>(null);
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  useEffect(() => () => recognition.current?.abort(), []);
  if (!Recognition) return null;

  const start = () => {
    setError('');
    const r = new Recognition();
    r.lang = navigator.language || 'en-GB';
    r.interimResults = true;
    r.continuous = true;
    const base = latest.current.value;
    const join = base && !/\s$/.test(base) ? ' ' : '';
    let spoken = '';
    r.onresult = (event: any) => {
      let finals = '';
      let interim = '';
      for (let i = 0; i < event.results.length; i++) {
        const text = event.results[i][0].transcript;
        if (event.results[i].isFinal) finals += text;
        else interim += text;
      }
      spoken = (finals + interim).trim();
      latest.current.onChange(base + (spoken ? join + spoken : ''));
    };
    r.onerror = (event: any) => {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed')
        setError('Allow the microphone for Abralo to dictate.');
      else if (event.error !== 'no-speech' && event.error !== 'aborted') setError('Dictation stopped.');
    };
    r.onend = () => {
      setListening(false);
      recognition.current = null;
    };
    recognition.current = r;
    try {
      r.start();
      setListening(true);
    } catch {
      setError('Dictation is unavailable right now.');
    }
  };

  return (
    <>
      <button
        type="button"
        className={`icon dictate${listening ? ' listening' : ''}`}
        aria-label={listening ? 'Stop dictating' : 'Dictate'}
        aria-pressed={listening}
        title={error || (listening ? 'Listening… tap to stop' : 'Dictate')}
        disabled={disabled}
        onClick={() => (listening ? recognition.current?.stop() : start())}
      >
        <Mic size={18} />
      </button>
      {error && (
        <span className="dictate-error" role="status">
          {error}
        </span>
      )}
    </>
  );
}
