// [INPUT]: Profile identifier and OS keychain access via github.com/zalando/go-keyring.
// [OUTPUT]: namespacedKeyring implementing core.Keyring with per-profile service isolation.
// [POS]: Credential isolation adapter preventing collisions with standalone Godwit or sibling profiles.
// [PROTOCOL]: Update this header and sidecar/CLAUDE.md if the service prefix or keyring backend changes.
package main

import (
	"fmt"
	"strings"

	"github.com/zalando/go-keyring"
)

type namespacedKeyring struct {
	prefix string
}

func newNamespacedKeyring(profileID string) namespacedKeyring {
	return namespacedKeyring{prefix: fmt.Sprintf("diehao-mail/%s", profileID)}
}

func (k namespacedKeyring) serviceName(service string) string {
	s := strings.TrimSpace(service)
	if s == "" {
		return k.prefix
	}
	return k.prefix + "/" + s
}

func (k namespacedKeyring) Get(service string, user string) (string, error) {
	return keyring.Get(k.serviceName(service), user)
}

func (k namespacedKeyring) Set(service string, user string, secret string) error {
	return keyring.Set(k.serviceName(service), user, secret)
}

func (k namespacedKeyring) Delete(service string, user string) error {
	return keyring.Delete(k.serviceName(service), user)
}
