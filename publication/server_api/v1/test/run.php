<?php declare(strict_types=1);
/**
* Runs web_data_Test.php without PHPUnit (it is not a dependency of this project).
* It gives the test file the few PHPUnit names it uses. Exit code 1 when a case fails.
* php publication/server_api/v1/test/run.php
*/
namespace PHPUnit\Framework\Attributes {
	#[\Attribute] final class DataProvider { public function __construct(public string $name) {} }
}
namespace PHPUnit\Framework {
	class TestCase {
		public static int $assertions = 0;
		public ?string $expected_exception = null;
		public function expectException(string $class) : void { $this->expected_exception = $class; }
		private static function check(bool $ok, string $message) : void {
			self::$assertions++;
			if (!$ok) {
				throw new \RuntimeException($message);
			}
		}
		public function assertSame(mixed $expected, mixed $actual, string $message='') : void {
			self::check($expected===$actual, $message.' expected '.var_export($expected, true).', got '.var_export($actual, true));
		}
		public function assertTrue(mixed $value, string $message='') : void { $this->assertSame(true, $value, $message); }
		public function assertFalse(mixed $value, string $message='') : void { $this->assertSame(false, $value, $message); }
		public function assertNull(mixed $value, string $message='') : void { $this->assertSame(null, $value, $message); }
		public function assertNotNull(mixed $value, string $message='') : void { self::check($value!==null, $message.' unexpected null'); }
		public function assertStringContainsString(string $needle, string $text, string $message='') : void {
			self::check(str_contains($text, $needle), $message.' '.$needle.' not in '.$text);
		}
	}
}
namespace {
	if (PHP_SAPI!=='cli') {
		exit(1);
	}
	ini_set('error_log', '/dev/null'); // refusals are logged: noise here
	require __DIR__ . '/web_data_Test.php';

	$cases = 0;
	$failed = 0;
	foreach ((new ReflectionClass('web_data_test'))->getMethods() as $method) {
		if (!str_starts_with($method->name, 'test_')) {
			continue;
		}
		$providers = $method->getAttributes(PHPUnit\Framework\Attributes\DataProvider::class);
		$sets = $providers ? web_data_test::{$providers[0]->newInstance()->name}() : ['' => []];
		foreach ($sets as $label => $arguments) {
			$cases++;
			$case = new web_data_test();
			try {
				$method->invoke($case, ...array_values($arguments));
				if ($case->expected_exception!==null) {
					throw new LogicException('did not throw '.$case->expected_exception);
				}
			} catch (Throwable $e) {
				if ($case->expected_exception!==null && $e instanceof $case->expected_exception) {
					continue;
				}
				$failed++;
				echo 'FAIL '.$method->name.' ['.$label.']: '.$e->getMessage().PHP_EOL;
			}
		}
	}
	echo json_encode(['cases' => $cases, 'failed' => $failed, 'assertions' => PHPUnit\Framework\TestCase::$assertions]).PHP_EOL;
	exit($failed===0 && $cases>0 ? 0 : 1);
}
