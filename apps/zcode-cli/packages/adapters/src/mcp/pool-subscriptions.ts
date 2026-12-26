import type { McpPort, McpResourceSubscriptionRequest } from "@zcode/contracts";

type Subscription = { active: boolean; pending: number };

export interface McpLeaseSubscriptionRegistry {
  begin(request: McpResourceSubscriptionRequest, adapter: McpPort): {
    complete(): void;
    settle(): void;
  };
  hasActive(serverName: string): boolean;
  release(serverName: string, adapter: McpPort): void;
  remove(serverName: string, uri: string, subscriberKey: string): void;
  removeBySubscriber(prefix: string): void;
}

export function createMcpLeaseSubscriptionRegistry(): McpLeaseSubscriptionRegistry {
  const subscriptions = new Map<string, Map<string, Subscription>>();

  const remove = (serverName: string, item: string): void => {
    const keys = subscriptions.get(serverName);
    keys?.delete(item);
    if (keys?.size === 0) subscriptions.delete(serverName);
  };

  return {
    begin(request, adapter) {
      const { serverName, uri, subscriberKey } = request;
      const item = JSON.stringify([uri, subscriberKey]);
      const keys = subscriptions.get(serverName) ?? new Map<string, Subscription>();
      const subscription = keys.get(item) ?? { active: false, pending: 0 };
      subscription.pending++;
      keys.set(item, subscription);
      subscriptions.set(serverName, keys);
      return {
        complete() {
          if (subscriptions.get(serverName)?.get(item) === subscription) {
            subscription.active = true;
          } else {
            void adapter.unsubscribeResource?.({ serverName, uri, subscriberKey }).catch(() => undefined);
          }
        },
        settle() {
          subscription.pending--;
          if (
            subscription.pending === 0 &&
            !subscription.active &&
            keys.get(item) === subscription
          )
            remove(serverName, item);
        },
      };
    },
    hasActive(serverName) {
      return [...(subscriptions.get(serverName)?.values() ?? [])].some((item) => item.active);
    },
    release(serverName, adapter) {
      const keys = subscriptions.get(serverName);
      subscriptions.delete(serverName);
      for (const item of keys?.keys() ?? []) {
        const [uri, subscriberKey] = JSON.parse(item) as [string, string];
        void adapter.unsubscribeResource?.({ serverName, uri, subscriberKey }).catch(() => undefined);
      }
    },
    remove(serverName, uri, subscriberKey) {
      remove(serverName, JSON.stringify([uri, subscriberKey]));
    },
    removeBySubscriber(prefix) {
      for (const [serverName, keys] of subscriptions) {
        for (const item of keys.keys()) {
          if ((JSON.parse(item) as [string, string])[1].startsWith(prefix)) remove(serverName, item);
        }
      }
    },
  };
}
