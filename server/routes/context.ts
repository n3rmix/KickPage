/** What every route module gets from buildApp. */
import type { FastifyInstance } from 'fastify';
import type { AppOptions } from '../app.ts';
import type { ArticleService } from '../articles.ts';
import type { BriefingService } from '../briefing.ts';
import type { CalendarService } from '../calendar.ts';
import type { CveService } from '../cve.ts';
import type { FeedService } from '../feeds.ts';
import type { NewsApiService } from '../news-api.ts';
import type { OpenRouterService } from '../openrouter.ts';
import type { ReadState, SavedState } from '../read-state.ts';
import type { StatusService } from '../status.ts';
import type { ConfigStore } from '../store.ts';
import type { TaskStore } from '../tasks.ts';
import type { WeatherService } from '../weather.ts';

export interface RouteContext {
  app: FastifyInstance;
  options: AppOptions;
  store: ConfigStore;
  /** The full state the UI renders; returned by every change. */
  state: () => object;
  feeds: FeedService;
  articles: ArticleService;
  cves: CveService;
  briefings: BriefingService;
  calendars: CalendarService;
  tasks: TaskStore;
  weather: WeatherService;
  news: NewsApiService;
  readState: ReadState;
  savedState: SavedState;
  statusService: StatusService;
  openRouter: OpenRouterService;
  /** Ids of the widgets that exist now, so state of deleted ones can be dropped. */
  liveWidgets: () => string[];
}
